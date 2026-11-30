// AI helper: POST /api/ask
// Body: { messages: [{role: "user"|"assistant", content: string}], lang: "en"|"he", services: [TMDB provider ids the user has],
//         liked: [title ids the user marked "I liked it"] }
// Header: Authorization: Bearer <Firebase ID token of a signed-in user>
// Returns: { message: string, ids: [title ids] }
//
// Claude answers by searching the real catalog (the site's static catalog files, ./_catalog.js) through tools,
// so it can only recommend titles that exist on the site. Needs ANTHROPIC_API_KEY in Vercel.
// Who is asking and how many questions they asked today: Firebase (the user's ID token, checked by Google,
// and their own users/{uid}/aiSuggestions documents in Firestore, which also count toward the daily limit).

const cat = require("./_catalog");
const FB_API_KEY = "AIzaSyCT9puO2T7Vwq9LV0krL21aRn5TsxMpbrM";   // the site's public Firebase web key
const FS = "https://firestore.googleapis.com/v1/projects/ma-roim/databases/(default)/documents";
const MODEL = process.env.AI_MODEL || "claude-sonnet-5-5";
const DAILY_LIMIT = Number(process.env.AI_DAILY_LIMIT || 40);
const MAX_ROUNDS = 6;

// Streaming services in Israel the catalog knows (TMDB / JustWatch provider ids)
// Disney+ comes from its US catalog (not tracked for Israel)
const SERVICES = { "Netflix": 8, "HBO Max": 1899, "Amazon Prime Video": 119, "Apple TV": 350, "Disney+": 337 };
const SERVICE_NAME = Object.fromEntries(Object.entries(SERVICES).map(([n, id]) => [id, n]));

const TOOLS = [
  {
    name: "find_titles",
    description:
      "Search the catalog of US and Israeli movies and TV series (1980–today) by any combination of filters. " +
      "Results are sorted by popularity (IMDb votes). Every filter is optional. Use several calls with different filters when helpful.",
    input_schema: {
      type: "object",
      properties: {
        person: { type: "string", description: "Actor, director, writer or creator name in English or Hebrew, e.g. 'James McAvoy'. Partial names work." },
        person_role: { type: "string", enum: ["cast", "director", "writer", "creator", "composer"] },
        genre: { type: "string", description: "One broad genre in English: Horror, Comedy, Drama, Thriller, Crime, Romance, Animation, Documentary, Science Fiction, Fantasy, Action, Adventure, Mystery, Family, War, Western, History, Music. TV series use TV genres instead: Drama, Comedy, Crime, Mystery, Reality, Sci-Fi & Fantasy, Action & Adventure, War & Politics, Kids — there is no 'Thriller' genre for TV, use tag 'thriller' or genre Mystery/Crime." },
        tag: { type: "string", description: "A subgenre, theme or keyword, matched inside each title's tags (detailed genres + TMDB keywords). Examples: 'psychological' (finds psychological horror/thriller/drama), 'psychological horror', 'thriller', 'time travel', 'heist', 'serial killer', 'twist ending', 'based on novel', 'coming of age', 'dystopia', 'mockumentary', 'true story'. One tag per call; combine with genre/type/scores." },
        title_type: { type: "string", enum: ["movie", "tv"] },
        min_year: { type: "integer" }, max_year: { type: "integer" },
        min_imdb: { type: "number", description: "Minimum IMDb rating, 0–10" },
        min_rt: { type: "integer", description: "Minimum Rotten Tomatoes score, 0–100 (mostly available for movies)" },
        min_mc: { type: "integer", description: "Minimum Metacritic score, 0–100 (mostly available for movies)" },
        israeli: { type: "boolean", description: "true for Israeli titles only, false for non-Israeli only" },
        min_votes: { type: "integer", description: "Minimum number of IMDb votes, to skip obscure titles (e.g. 5000)" },
        on_my_services: { type: "boolean", description: "true to return only titles streaming in Israel on the user's own streaming services" },
        service: { type: "string", enum: Object.keys(SERVICES), description: "Only titles streaming in Israel on this service" },
        limit: { type: "integer", description: "Max results, default 15, max 40" },
      },
    },
  },
  {
    name: "search_by_name",
    description: "Look up titles by their English or Hebrew name, e.g. to learn about a title the user mentions ('something like Fauda').",
    input_schema: { type: "object", properties: { name: { type: "string" } }, required: ["name"] },
  },
  {
    name: "similar_to_my_likes",
    description: "Titles similar to the ones the user marked as liked (people who liked those also liked these), best match first. " +
      "Only available when the user has liked titles. Use it for open requests ('what should I watch tonight?') or together with other searches.",
    input_schema: { type: "object", properties: { title_type: { type: "string", enum: ["movie", "tv"] }, min_year: { type: "integer" }, limit: { type: "integer", description: "default 15, max 30" } } },
  },
  {
    name: "present_results",
    description:
      "Give the user your answer. Always finish by calling this exactly once. 'message' is a short reply in the user's language " +
      "(a sentence or two of framing, plus one short line per pick saying why it fits). 'title_ids' are the ids of the titles you " +
      "recommend, best first, taken only from tool results. If nothing matches all the user's conditions, say so plainly and offer the closest matches.",
    input_schema: {
      type: "object",
      properties: { message: { type: "string" }, title_ids: { type: "array", items: { type: "string" }, maxItems: 12 } },
      required: ["message", "title_ids"],
    },
  },
];

function slim(t) {
  return {
    id: t.id, title: t.title, title_he: t.title_he || undefined, type: t.type, year: t.year, end_year: t.end_year || undefined,
    israeli: t.israeli || undefined, genres: (t.genres || []).slice(0, 4), imdb: t.imdb_rating, votes: t.imdb_votes,
    rotten_tomatoes: t.rt_score ?? undefined, metacritic: t.mc_score ?? undefined, seasons: t.seasons || undefined,
    runtime_min: t.runtime_min || undefined, overview: (t.overview_en || t.overview_he || "").slice(0, 220) || undefined,
    tags: (t.tags || []).slice(0, 8),
  };
}

// ---------- "I liked it": titles similar to the liked ones get about a quarter of the weight ----------
// site/taste/{movie,tv}.json: { ids: [title ids], r: [[indexes of the titles TMDB recommends for ids[i]], ...] } (scripts/tmdb_recs.py)
const LIKE_WEIGHT = 0.25;
let tasteCache = null;
async function taste(host) {
  if (tasteCache) return tasteCache;
  const recs = new Map();
  for (const ty of ["movie", "tv"]) {
    try {
      const r = await fetch(`https://${host}/taste/${ty}.json`); if (!r.ok) continue;
      const d = await r.json();
      d.ids.forEach((id, i) => recs.set(id, (d.r[i] || []).map(k => d.ids[k])));
    } catch (e) { /* no taste data: likes still go to the model by name */ }
  }
  return (tasteCache = recs);
}
// How close each title is to the liked ones, 0..1: in a liked title's recommendations (higher = nearer the top), or the other way round
function likeScores(recs, liked) {
  const raw = new Map(), add = (id, v) => raw.set(id, (raw.get(id) || 0) + v);
  const likedSet = new Set(liked);
  for (const L of liked) (recs.get(L) || []).forEach((id, r) => { if (!likedSet.has(id)) add(id, 1 - r / 40); });
  for (const [id, rs] of recs) if (!likedSet.has(id)) for (const L of rs) if (likedSet.has(L)) add(id, .5);
  const max = Math.max(1, ...raw.values()), out = new Map(); for (const [id, v] of raw) out.set(id, v / max);
  return out;
}

async function runTool(name, input, token, myServices, likeCtx) {
  if (name === "find_titles") {
    const args = {};
    for (const k of ["person", "person_role", "genre", "tag", "title_type", "min_year", "max_year", "min_imdb", "min_rt", "min_mc", "israeli", "min_votes"])
      if (input[k] !== undefined && input[k] !== null && input[k] !== "") args[k] = input[k];
    const svc = [];
    if (input.on_my_services) svc.push(...myServices);
    if (input.service && SERVICES[input.service]) svc.push(SERVICES[input.service]);
    if (svc.length) args.on_services = [...new Set(svc)];
    else if (input.on_my_services) return { count: 0, results: [], note: "The user hasn't picked their services. Search without this filter and tell them they can pick services under Where to watch on any title." };
    args.lim = Math.min(Math.max(Number(input.limit) || 15, 1), 40);
    let rows = cat.withDetails(cat.findTitles(args));   // only titles with a poster are in the catalog
    if (likeCtx && likeCtx.scores.size) {   // re-rank: 75% the search's own order (popularity), 25% closeness to the user's likes
      const n = rows.length || 1, sc = t => (1 - LIKE_WEIGHT) * (1 - rows.indexOf(t) / n) + LIKE_WEIGHT * (likeCtx.scores.get(t.id) || 0);
      rows = [...rows].sort((a, b) => sc(b) - sc(a));
    }
    return { count: rows.length, results: rows.map(t => withLike(slim(t), likeCtx)) };
  }
  if (name === "search_by_name") {
    const rows = cat.withDetails(cat.searchTitles(String(input.name || ""), 8));
    return { count: rows.length, results: rows.map(t => withLike(slim(t), likeCtx)) };
  }
  if (name === "similar_to_my_likes") {
    if (!likeCtx || !likeCtx.scores.size) return { count: 0, results: [], note: "The user hasn't liked any titles yet (or none we have data for)." };
    const lim = Math.min(Math.max(Number(input.limit) || 15, 1), 30);
    const top = [...likeCtx.scores.entries()].sort((a, b) => b[1] - a[1]).slice(0, 120).map(([id]) => id);
    let rows = cat.byIds(top).filter(t => !likeCtx.liked.has(t.id));
    if (input.title_type) rows = rows.filter(t => t.type === input.title_type);
    if (input.min_year) rows = rows.filter(t => (t.year || 0) >= input.min_year);
    rows.sort((a, b) => likeCtx.scores.get(b.id) - likeCtx.scores.get(a.id));
    return { count: Math.min(rows.length, lim), results: cat.withDetails(rows.slice(0, lim)).map(t => withLike(slim(t), likeCtx)) };
  }
  return { error: "unknown tool" };
}

const withLike = (o, likeCtx) => { const v = likeCtx && likeCtx.scores.get(o.id); if (v) o.like_match = Math.round(v * 100) / 100; return o; };

// The signed-in user behind a Firebase ID token (Google checks the token), or null
async function getUser(token) {
  if (!token) return null;
  const r = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${FB_API_KEY}`,
    { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ idToken: token }) });
  const u = r.ok ? ((await r.json()).users || [])[0] : null;
  return u && u.localId ? { id: u.localId, email: u.email } : null;
}

// Questions asked in the last 24 hours: the user's own users/{uid}/aiSuggestions documents
async function usedToday(token, userId) {
  const since = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
  const r = await fetch(`${FS}/users/${userId}:runAggregationQuery`, {
    method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ structuredAggregationQuery: {
      structuredQuery: { from: [{ collectionId: "aiSuggestions" }], where: { fieldFilter: { field: { fieldPath: "at" }, op: "GREATER_THAN_OR_EQUAL", value: { timestampValue: since } } } },
      aggregations: [{ alias: "n", count: {} }] } }),
  });
  if (!r.ok) return 0;
  const rows = await r.json();
  return Number((((rows[0] || {}).result || {}).aggregateFields || {}).n?.integerValue || 0);
}

// Log the question (also counts toward the daily limit). The Firestore rules limit this to the user's own documents.
function logSuggestion(token, userId, prompt, result) {
  const str = v => ({ stringValue: String(v) });
  return fetch(`${FS}/users/${userId}/aiSuggestions`, {
    method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ fields: {
      prompt: str(prompt.slice(0, 2000)), answer: str(result.message.slice(0, 4000)),
      titleIds: { arrayValue: { values: result.ids.map(str) } }, at: { timestampValue: new Date().toISOString() },
    } }),
  }).catch(() => {});
}

async function callClaude(body) {
  const r = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "x-api-key": process.env.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!r.ok) throw Object.assign(new Error(`Claude API ${r.status}: ${(await r.text()).slice(0, 300)}`), { status: r.status });
  return r.json();
}

function system(lang, myServices, likedNames) {
  const names = myServices.map(id => SERVICE_NAME[id]).filter(Boolean);
  const today = new Date().toISOString().slice(0, 10);
  return `You are the recommendation helper on "Ma Roim" (Hebrew for "what are we watching?"), a site listing US and Israeli movies and TV series from 1980 to today. Today is ${today}.
Find titles that fit what the user asks for, using only the catalog tools. Never recommend a title that did not come back from a tool.
- Be fast: make all the searches you need in ONE turn (several tool calls at once), then call present_results right after seeing the results. Don't search again unless the first results are empty.
- Turn the request into filters: person, genre, type, years, minimum IMDb / Rotten Tomatoes / Metacritic score, Israeli or not.
- Broad genres are coarse. For subgenres and themes ("psychological horror", "heist", "time travel", "slow burn", "based on a true story") use the tag filter, possibly in parallel with a genre search, e.g. tag "psychological" + genre "Horror", and tag "psychological" + title_type "tv".
- "After 2020" means min_year 2021. "Rated 8 or above on IMDb" means min_imdb 8.
- If the strict search finds nothing, loosen one condition at a time and say clearly which condition the suggestions don't meet.
- For "something like X", look X up with search_by_name, then search by its genres and similar filters.
- Streaming in Israel: the user's services are ${names.length ? names.join(", ") : myServices.length ? "set (smaller services)" : "not picked yet"}. When they ask for something they can watch now, on their services, or on a named service, use on_my_services or service. That data covers about 13,000 popular titles (Disney+ from its US catalog), so if it finds too little, also search without it and say which picks aren't on their services.
${likedNames && likedNames.length ? `- The user marked these titles as liked: ${likedNames.join("; ")}. Give closeness to them about a quarter of the weight when choosing: the request itself comes first, but among titles that fit it, prefer ones like these. Search results are already ranked with this in mind, and 'like_match' (0–1) shows how close a title is. For open requests ("what should I watch?") also call similar_to_my_likes. Don't recommend titles the user already liked.
` : ""}- Prefer well-known titles (use min_votes around 2000+) unless the user wants hidden gems.
- Reply in ${lang === "he" ? "Hebrew" : "English"} (or in the language the user writes in). Use Hebrew titles when replying in Hebrew if they exist.
- Keep the message short and concrete. No markdown headings or tables.
- Don't comment on what you left out, e.g. don't note that a title the user mentioned isn't in the list.
Finish by calling present_results exactly once.`;
}

module.exports = async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "POST") return res.status(405).json({ error: "Use POST" });
  if (!process.env.ANTHROPIC_API_KEY) return res.status(503).json({ error: "not_configured" });
  try {
    const body = typeof req.body === "string" ? JSON.parse(req.body || "{}") : (req.body || {});
    const token = (req.headers.authorization || "").replace(/^Bearer\s+/i, "");
    const user = await getUser(token);
    if (!user || !user.id) return res.status(401).json({ error: "sign_in" });
    if ((await usedToday(token, user.id)) >= DAILY_LIMIT) return res.status(429).json({ error: "limit" });

    const lang = body.lang === "he" ? "he" : "en";
    const myServices = (Array.isArray(body.services) ? body.services : []).map(Number).filter(n => Number.isInteger(n) && n > 0).slice(0, 30);
    const liked = (Array.isArray(body.liked) ? body.liked : []).map(String).filter(id => /^[QMS]\d+$/.test(id)).slice(-60);
    let likeCtx = null, likedNames = [];
    if (liked.length) {
      const [recs, lr] = await Promise.all([taste(req.headers.host), cat.byIds(liked)]);
      likeCtx = { liked: new Set(liked), scores: likeScores(recs, liked) };
      likedNames = lr.map(t => `${t.title}${t.year ? ` (${t.year})` : ""}`);
    }
    const history = (Array.isArray(body.messages) ? body.messages : [])
      .filter(m => m && (m.role === "user" || m.role === "assistant") && typeof m.content === "string" && m.content.trim())
      .slice(-10).map(m => ({ role: m.role, content: m.content.slice(0, 2000) }));
    if (!history.length || history[history.length - 1].role !== "user") return res.status(400).json({ error: "empty" });

    // Discover sends the candidates itself (famous titles that fit the taste): one quick call that picks from them, no searching
    const pickFrom = (Array.isArray(body.pick_from) ? body.pick_from : []).map(String).filter(id => /^[QMS]\d+$/.test(id)).slice(0, 80);
    if (pickFrom.length) {
      const rows = cat.withDetails(cat.byIds(pickFrom));
      const ok = new Set(rows.map(t => t.id));
      const resp = await callClaude({
        model: MODEL, max_tokens: 1500, system: system(lang, myServices), tools: TOOLS.filter(t => t.name === "present_results"),
        tool_choice: { type: "tool", name: "present_results" },
        messages: [...history.slice(0, -1), { role: "user", content: `${history[history.length - 1].content}\n\nPick only from these titles (use their ids):\n${JSON.stringify(rows.map(slim))}` }],
      });
      const present = resp.content.find(b => b.type === "tool_use" && b.name === "present_results");
      const result = present ? { message: String(present.input.message || ""), ids: (present.input.title_ids || []).map(String).filter(id => ok.has(id)).slice(0, 12) } : { message: "", ids: [] };
      await logSuggestion(token, user.id, history[history.length - 1].content, result);
      return res.status(200).json(result);
    }

    const messages = [...history];
    let result = null;
    for (let round = 0; round < MAX_ROUNDS && !result; round++) {
      const lastRound = round === MAX_ROUNDS - 1;
      const resp = await callClaude({
        model: MODEL, max_tokens: 1000, system: system(lang, myServices, likedNames), tools: likeCtx ? TOOLS : TOOLS.filter(t => t.name !== "similar_to_my_likes"), messages,
        tool_choice: lastRound ? { type: "tool", name: "present_results" } : { type: "auto" },
      });
      messages.push({ role: "assistant", content: resp.content });
      const uses = resp.content.filter(b => b.type === "tool_use");
      if (!uses.length) {   // answered in plain text without the tool
        const text = resp.content.filter(b => b.type === "text").map(b => b.text).join("\n").trim();
        result = { message: text, ids: [] };
        break;
      }
      const present = uses.find(u => u.name === "present_results");
      if (present) {
        result = { message: String(present.input.message || ""), ids: (present.input.title_ids || []).map(String).slice(0, 12) };
        break;
      }
      // Run all searches from this turn at the same time
      const outputs = await Promise.all(uses.map(async u => {
        let out;
        try { out = await runTool(u.name, u.input || {}, token, myServices, likeCtx); }
        catch (e) { out = { error: String(e.message || e) }; }
        return { type: "tool_result", tool_use_id: u.id, content: JSON.stringify(out) };
      }));
      if (!result) messages.push({ role: "user", content: outputs });
    }
    if (!result) result = { message: "", ids: [] };

    await logSuggestion(token, user.id, history[history.length - 1].content, result);

    return res.status(200).json(result);
  } catch (e) {
    console.error(e);
    return res.status(e.status === 429 || e.status === 529 ? 503 : 500).json({ error: "failed" });
  }
};
