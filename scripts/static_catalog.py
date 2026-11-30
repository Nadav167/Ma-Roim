# The whole catalog as static files the site reads directly (replaces the Supabase database for the catalog).
#
# Writes, under site/cat/ (every file gzipped: NAME.json.gz; the site and site/api unzip them):
#   cards.json          every shown title (with a poster), card fields only, as compact rows. Loaded in the
#                       background: instant search over the whole catalog, browse pages with filters and
#                       sorting, person pages, Discover. Brotli on Vercel makes it ~1/5 of its size on the wire.
#   tags.json           {title_id: [tags]} for the AI helper and Discover's taste matching.
#   t/NN.json           what a title page adds to its card (overview, links, trailers...), 128 shards by title number.
#   c/NN.json           cast and crew of each title, 256 shards by title number:
#                       {title_id: [[role, ord, character, person_id, name, name_he, photo], ...]}
#   p/NN.json           people, 256 shards by person number:
#                       {person_id: [name, name_he, photo, birth_year, death_year, [[title_id, role], ...]]}
#   ps/<key>.json       people search: every name word's first two letters -> the most popular people with a
#                       word starting with them: [[person_id, name, name_he, photo, popularity step, known_for_id], ...]
#   meta.json           counts and the build time (plain JSON); the site's cache key for all of the above.
#
# The shard of a title or person is the number in its id (Q12345 -> 12345) modulo the shard count;
# site/index.html and site/api/*.js compute the same.
#
# Input: the pipeline's out/ma_roim_titles.json, out/credits.json and out/people.json (same rows the old
# supabase_load*.py scripts uploaded). For testing: --db DIR reads titles.json/credits.json/people.json
# exported from the old database instead.
import json, os, re, sys, gzip, shutil, unicodedata, collections, time, math

T_SHARDS, C_SHARDS, P_SHARDS = 128, 256, 256
PS_MAX = 1500          # people per search shard (the most popular; the rest are crew few people search for)
PS_MIN_POP = 2000      # people whose titles have fewer votes than this in total aren't searchable by name
OUT = "site/cat"

def num(v, cast):
    try: return cast(v) if v not in ("", None) else None
    except (TypeError, ValueError): return None

def rows_from_pipeline():
    """Title rows exactly as scripts/supabase_load.py + supabase_load_tags.py --with-stream built them."""
    src = [r for r in json.load(open("out/ma_roim_titles.json", encoding="utf-8")) if "Adult" not in (r["genres"] or "")]
    rows, seen_imdb = [], set()
    for r in src:
        imdb = r["imdb_url"].rstrip("/").rsplit("/", 1)[1] if r["imdb_url"] else None
        if imdb in seen_imdb: imdb = None
        if imdb: seen_imdb.add(imdb)
        w = r.get("watch_il") or {}
        rows.append({
            "id": r["wikidata_id"], "imdb_id": imdb, "type": "tv" if r["type"] == "TV series" else "movie",
            "title": r["title"], "title_he": r["title_he"] or None, "original_title": r["original_title"] or None,
            "year": num(r["year"], int), "end_year": num(r["end_year"], int),
            "israeli": "Israel" in r["country"], "us": "United States" in r["country"],
            "genres": [g for g in (r["genres"] or "").split(", ") if g],
            "runtime_min": num(r["runtime_min"], int), "seasons": num(r["seasons"], int), "episodes": num(r["episodes"], int),
            "imdb_rating": num(r["imdb_rating"], float), "imdb_votes": num(r["imdb_votes"], int) or 0,
            "poster_en": r["poster_en"] or None, "poster_he": r["poster_he"] or None, "backdrop": r["backdrop"] or None,
            "overview_en": r["overview_en"] or None, "overview_he": r["overview_he"] or None,
            "imdb_url": r["imdb_url"] or None, "wikipedia_en": r["wikipedia_en"] or None, "wikipedia_he": r["wikipedia_he"] or None,
            "metacritic_url": r["metacritic_url"] or None,
            "rt_score": num(r.get("rt_score"), int), "mc_score": num(r.get("mc_score"), int), "rt_url": r.get("rt_url") or None,
            "tags": r.get("tags") or [], "trailer_en": r.get("trailer_en") or None, "trailer_he": r.get("trailer_he") or None,
            "stream_il": sorted({p[0] for p in (w.get("stream") or []) + (w.get("free") or [])} | set(r.get("stream_us") or [])),
            "listed": bool(r["poster_en"] or r["poster_he"]), "search_alias": r.get("search_alias") or None,
        })
    ids = {r["id"] for r in rows}
    best = {}
    for c in json.load(open("out/credits.json", encoding="utf-8")):
        if c["title_id"] not in ids: continue
        k = (c["title_id"], c["person_id"], c["role"])
        if k not in best or c["ord"] < best[k]["ord"]: best[k] = c
    credits = list(best.values())
    used = {c["person_id"] for c in credits}
    people = [p for p in json.load(open("out/people.json", encoding="utf-8")) if p["id"] in used]
    return rows, credits, people

def rows_from_db(d):
    load = lambda n: json.load(open(os.path.join(d, n), encoding="utf-8"))
    return load("titles.json"), load("credits.json"), load("people.json")

def idnum(x):
    m = re.search(r"\d+", str(x)); return int(m.group()) if m else 0

def norm(s):
    """Same as the site's norm(): lower case, no Hebrew vowel marks, letters and digits only."""
    s = unicodedata.normalize("NFKD", (s or "").lower())
    s = re.sub(r"[֑-ׇ]", "", s)
    s = "".join(ch if (ch.isalnum() or ch.isspace()) else " " for ch in s)   # accents become spaces, as in the site
    return re.sub(r"\s+", " ", s).strip()

def ps_key(word):
    return "-".join(f"{ord(ch):x}" for ch in word[:2])

TMDB = "https://image.tmdb.org/t/p/w500"
def short_img(u):   # the site expands "~" back to the TMDB address
    return "~" + u[len(TMDB):] if u and u.startswith(TMDB) else u

def dump(path, obj):
    """Gzipped JSON (mtime 0, so an unchanged file is byte-for-byte the same and git stores nothing new).
    The site unzips it in the browser; Vercel's free plan takes at most 100 MB of static files, and zipped
    the whole catalog is about a quarter of that."""
    raw = json.dumps(obj, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    with open(path + ".gz", "wb") as f:
        with gzip.GzipFile(fileobj=f, mode="wb", compresslevel=9, mtime=0, filename="") as z:
            z.write(raw)
    return os.path.getsize(path + ".gz")

def main():
    t0 = time.time()
    rows, credits, people = rows_from_db(sys.argv[sys.argv.index("--db") + 1]) if "--db" in sys.argv else rows_from_pipeline()
    by_id = {r["id"]: r for r in rows}
    credits = [c for c in credits if c["title_id"] in by_id]
    if os.path.isdir(OUT): shutil.rmtree(OUT)
    for d in ("t", "c", "p", "ps"): os.makedirs(f"{OUT}/{d}")
    sizes = collections.Counter()

    # ---- cards ----
    shown = sorted((r for r in rows if r.get("listed", True) and (r["poster_en"] or r["poster_he"])),
                   key=lambda r: -(r["imdb_votes"] or 0))
    genres = sorted({g for r in shown for g in r["genres"]})
    gi = {g: i for i, g in enumerate(genres)}
    F = ["id", "ty", "t", "th", "ot", "sa", "y", "ye", "il", "us", "g", "rt", "v", "rs", "ms", "p", "ph", "st"]
    def card(r):
        th = r["title_he"] if r["title_he"] and r["title_he"] != r["title"] else None
        ot = r["original_title"] if r["original_title"] and r["original_title"] not in (r["title"], r["title_he"]) else None
        return [r["id"], 1 if r["type"] == "tv" else 0, r["title"], th, ot, r.get("search_alias"), r["year"], r["end_year"],
                1 if r["israeli"] else 0, 0 if not r["israeli"] and r["us"] is False else 1,
                [gi[g] for g in r["genres"]], float(r["imdb_rating"]) if r["imdb_rating"] is not None else None,
                r["imdb_votes"] or 0, r["rt_score"], r["mc_score"], short_img(r["poster_en"]), short_img(r["poster_he"]),
                r.get("stream_il") or []]
    sizes["cards"] = dump(f"{OUT}/cards.json", {"f": F, "g": genres, "r": [card(r) for r in shown]})
    sizes["tags"] = dump(f"{OUT}/tags.json", {r["id"]: r["tags"] for r in shown if r.get("tags")})

    # ---- full title details, the site's item format (see site_catalog.py slim()) ----
    # Only what a title page adds to the card; the weekly-changing numbers (votes, scores) live in cards
    # only, so these files change only when a title's text or links do.
    tsh = collections.defaultdict(dict)
    for r in rows:
        tsh[idnum(r["id"]) % T_SHARDS][r["id"]] = {k: v for k, v in {
            "ru": r["rt_url"], "tr": r.get("trailer_en"), "trh": r.get("trailer_he"), "rm": r["runtime_min"], "s": r["seasons"],
            "b": r["backdrop"], "o": r["overview_en"], "oh": r["overview_he"], "imdb": r["imdb_url"], "we": r["wikipedia_en"],
            "wh": r["wikipedia_he"], "mc": r["metacritic_url"],
        }.items() if v not in (None, "")}
    for i in range(T_SHARDS): sizes["t"] += dump(f"{OUT}/t/{i}.json", tsh.get(i, {}))

    # ---- people: popularity = sum of the votes of their titles (as refresh_people_pop() did) ----
    ppl = {p["id"]: p for p in people}
    pop, best_title = collections.Counter(), {}
    for c in credits:
        v = by_id[c["title_id"]]["imdb_votes"] or 0
        pop[c["person_id"]] += v
        b = best_title.get(c["person_id"])
        if b is None or v > (by_id[b]["imdb_votes"] or 0): best_title[c["person_id"]] = c["title_id"]

    # ---- credits per title ----
    csh, per_person = collections.defaultdict(dict), collections.defaultdict(list)
    for c in sorted(credits, key=lambda c: (c["title_id"], c["ord"] if c["ord"] is not None else 9999)):
        p = ppl.get(c["person_id"])
        if not p: continue
        csh[idnum(c["title_id"]) % C_SHARDS].setdefault(c["title_id"], []).append(
            [c["role"], c["ord"], c.get("character") or None, p["id"], p["name"], p.get("name_he") or None, p.get("photo") or None])
        per_person[p["id"]].append(c)
    for i in range(C_SHARDS): sizes["c"] += dump(f"{OUT}/c/{i}.json", csh.get(i, {}))

    # ---- people pages ----
    psh = collections.defaultdict(dict)
    for pid, cs in per_person.items():
        p = ppl[pid]
        cs = sorted(cs, key=lambda c: (-(by_id[c["title_id"]]["year"] or 0), c["title_id"], c["role"]))   # stable order; the site sorts by votes
        psh[idnum(pid) % P_SHARDS][pid] = [p["name"], p.get("name_he") or None, p.get("photo") or None,
                                           p.get("birth_year"), p.get("death_year"),
                                           [[c["title_id"], c["role"]] for c in cs]]
    for i in range(P_SHARDS): sizes["p"] += dump(f"{OUT}/p/{i}.json", psh.get(i, {}))

    # ---- people search ----
    # Popularity as a coarse step (half powers of 2 of the votes), so the files barely change from week to week.
    step = lambda x: int(2 * math.log2(pop[x] + 1))
    buckets = collections.defaultdict(set)
    for pid in per_person:
        if pop[pid] < PS_MIN_POP: continue
        p = ppl[pid]
        for w in set(norm(p["name"]).split() + norm(p.get("name_he")).split()):
            if len(w) >= 2: buckets[ps_key(w)].add(pid)
    for k, pids in buckets.items():
        top = sorted(pids, key=lambda x: (-step(x), x))[:PS_MAX]
        sizes["ps"] += dump(f"{OUT}/ps/{k}.json", [[x, ppl[x]["name"], ppl[x].get("name_he") or None, ppl[x].get("photo") or None,
                                                    step(x), best_title.get(x)] for x in top])

    meta = {"built": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "titles": len(rows), "shown": len(shown),
            "people": len(per_person), "credits": sum(len(v) for v in per_person.values()),
            "shards": {"t": T_SHARDS, "c": C_SHARDS, "p": P_SHARDS}}
    meta["v"] = meta["built"].replace("-", "").replace(":", "")[:13]
    json.dump(meta, open(f"{OUT}/meta.json", "w"), separators=(",", ":"))
    print(json.dumps(meta), {k: f"{v / 1e6:.1f} MB" for k, v in sizes.items()},
          f"files: {sum(len(fs) for _, _, fs in os.walk(OUT))}", f"{time.time() - t0:.0f}s", flush=True)

if __name__ == "__main__":
    main()
