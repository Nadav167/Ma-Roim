// The catalog for the serverless functions (ask.js, t.js): the same static files the site reads
// (site/cat/*.json.gz, written by scripts/static_catalog.py), bundled with the functions through
// vercel.json → functions → includeFiles, and read from disk. Files starting with "_" in api/ are not
// functions themselves.

const fs = require("fs");
const path = require("path");
const zlib = require("zlib");

const T_SHARDS = 128, P_SHARDS = 256;
const ROOTS = [path.join(process.cwd(), "cat"), path.join(__dirname, "..", "cat")];
const tnum = id => +((String(id).match(/\d+/) || ["0"])[0]);
const TMDB_W500 = "https://image.tmdb.org/t/p/w500";
const img = u => (u && u[0] === "~" ? TMDB_W500 + u.slice(1) : u);

const cache = new Map();
function read(name) {   // name without .json.gz; null when the file doesn't exist
  if (cache.has(name)) return cache.get(name);
  let out = null;
  for (const root of ROOTS) {
    const f = path.join(root, name + ".json.gz");
    if (fs.existsSync(f)) { out = JSON.parse(zlib.gunzipSync(fs.readFileSync(f)).toString("utf8")); break; }
  }
  if (cache.size > 200) cache.clear();   // shards are small; cards and tags are re-read only after a clear
  cache.set(name, out);
  return out;
}

// Titles in the old database's column names (what the AI tools and link previews expect)
let TITLES = null, ORDER = null;
function titles() {
  if (TITLES) return TITLES;
  const d = read("cards"), tags = read("tags") || {};
  TITLES = new Map(); ORDER = [];
  for (const [id, ty, t, th, ot, sa, y, ye, il, us, gi, rt, v, rs, ms, p, ph, st] of d.r) {
    TITLES.set(id, {
      id, type: ty ? "tv" : "movie", title: t, title_he: th || null, original_title: ot || null, search_alias: sa || null,
      year: y, end_year: ye, israeli: !!il, us: !!us, genres: gi.map(i => d.g[i]), imdb_rating: rt, imdb_votes: v || 0,
      rt_score: rs, mc_score: ms, poster_en: img(p), poster_he: img(ph), stream_il: st || [], tags: tags[id] || [],
    });
    ORDER.push(id);   // most votes first
  }
  return TITLES;
}

// Adds what a title page has (overview, seasons, runtime, backdrop, links) to the given rows
function withDetails(rows) {
  return rows.map(r => {
    const d = (read(`t/${tnum(r.id) % T_SHARDS}`) || {})[r.id] || {};
    return { ...r, overview_en: d.o || null, overview_he: d.oh || null, seasons: d.s || null, runtime_min: d.rm || null, backdrop: d.b || null };
  });
}

function byIds(ids) {
  const T = titles();
  return ids.map(id => T.get(id)).filter(Boolean);
}

// Same as the site's norm(): lower case, no Hebrew vowel marks, letters and digits only
const norm = s => (s || "").toLowerCase().normalize("NFKD").replace(/[֑-ׇ]/g, "").replace(/[^\p{L}\p{N}\s]/gu, " ").replace(/\s+/g, " ").trim();

function searchTitles(q, lim = 60) {
  const T = titles(), nq = norm(q); if (!nq) return [];
  const hits = [];
  for (const id of ORDER) {
    const t = T.get(id);
    if (norm([t.title, t.title_he, t.original_title, t.search_alias].filter(Boolean).join(" ")).includes(nq)) hits.push(t);
  }
  const exact = t => norm(t.title) === nq || norm(t.title_he) === nq;
  return [...hits.filter(exact), ...hits.filter(t => !exact(t))].slice(0, lim);
}

const psKey = w => [...w].slice(0, 2).map(ch => ch.codePointAt(0).toString(16)).join("-");
// People whose English or Hebrew name contains the query (the most popular first)
function findPeople(q, lim = 50) {
  const nq = norm(q), words = nq.split(" ").filter(w => [...w].length >= 2);
  const seen = new Map();
  for (const w of words) for (const [id, name, name_he, , pop] of read("ps/" + psKey(w)) || []) {
    if (!seen.has(id) && (norm(name).includes(nq) || norm(name_he).includes(nq))) seen.set(id, pop);
  }
  return [...seen.entries()].sort((a, b) => b[1] - a[1]).slice(0, lim).map(([id]) => id);
}
function creditsOf(pid) {   // [[title_id, role], ...]
  const e = (read(`p/${tnum(pid) % P_SHARDS}`) || {})[pid];
  return e ? e[5] : [];
}

// The old find_titles() database function, over the static catalog
function findTitles(a) {
  const T = titles();
  let only = null;
  if (a.person && String(a.person).trim()) {
    only = new Set();
    for (const pid of findPeople(a.person)) for (const [tid, role] of creditsOf(pid)) if (!a.person_role || role === a.person_role) only.add(tid);
    if (!only.size) return [];
  }
  const genre = a.genre && String(a.genre).toLowerCase(), tag = a.tag && String(a.tag).toLowerCase();
  const svc = a.on_services && a.on_services.length ? new Set(a.on_services) : null;
  const out = [];
  for (const id of ORDER) {
    if (only && !only.has(id)) continue;
    const t = T.get(id);
    if (genre && !t.genres.some(g => g.toLowerCase().startsWith(genre))) continue;
    if (tag && !t.tags.some(x => x.toLowerCase().includes(tag))) continue;
    if (a.title_type && t.type !== a.title_type) continue;
    if (a.min_year != null && !(t.year >= a.min_year)) continue;
    if (a.max_year != null && !(t.year <= a.max_year)) continue;
    if (a.min_imdb != null && !(t.imdb_rating >= a.min_imdb)) continue;
    if (a.min_rt != null && !(t.rt_score >= a.min_rt)) continue;
    if (a.min_mc != null && !(t.mc_score >= a.min_mc)) continue;
    if (a.israeli != null && t.israeli !== a.israeli) continue;
    if (a.min_votes != null && !(t.imdb_votes >= a.min_votes)) continue;
    if (svc && !t.stream_il.some(p => svc.has(p))) continue;
    out.push(t);
    if (out.length >= Math.min(a.lim || 20, 100)) break;
  }
  return out;
}

module.exports = { titles, byIds, withDetails, searchTitles, findTitles, findPeople };
