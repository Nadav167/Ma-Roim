# Ma Roim · מה רואים — notes for every session

A bilingual (Hebrew-first, English) catalog of US and Israeli movies and TV series from 1980 to today,
with posters, scores (IMDb, Rotten Tomatoes, Metacritic), where to watch in Israel, user accounts and an AI helper.
Live at **https://ma-roim-site.vercel.app**. Owner: Nadav (doesn't write code; describes what he wants,
judges the result on the site, often from his phone). Talk to him in plain language, in Hebrew when he writes Hebrew.

## Where things live
- **Code**: this repo (GitHub `Nadav167/Ma-Roim`, private). The whole site is `site/index.html` (vanilla JS, one file).
- **Hosting**: Vercel project `ma-roim`, root directory `site`, deploys on every push to `main`.
  Commits must be authored as `Nadav167 <173299564+Nadav167@users.noreply.github.com>` or Vercel blocks the deploy.
- **Catalog**: static files, no database. `scripts/static_catalog.py` writes `site/cat/` (gzipped JSON: `cards`
  for search/browse/person pages, `t/` details, `c/` cast, `p/` people, `ps/` people search, `tags`); the site and
  `site/api/_catalog.js` unzip them. Vercel's free plan allows 100 MB of static files; the catalog is ~65 MB.
- **Accounts and user data**: Firebase project `ma-roim` (Authentication email/password + Firestore). Layout and
  permissions in `firebase/firestore.rules` (Nadav publishes them in the Firebase console). The web config in the
  site code is public by design. Moved from Supabase on 2026-11-30 (Supabase paused the free project); the old SQL
  stays in `supabase/` for reference only. The 2 old accounts were not moved.
- **Serverless functions**: `site/api/ask.js` (AI helper, needs `ANTHROPIC_API_KEY` in Vercel; checks the user's
  Firebase ID token and logs questions to `users/{uid}/aiSuggestions`), `site/api/t.js` (shared-link previews for
  WhatsApp: `/t/<id>`). Both read the catalog files bundled with them (`vercel.json` → `functions.includeFiles`).
- **Secrets** (never commit): `.secrets/tmdb_token`, `.secrets/omdb_key`. In GitHub Actions they are the repository
  secrets `TMDB_TOKEN`, `OMDB_KEY`.

## Data pipeline
`bash scripts/update_all.sh` rebuilds everything from Wikidata, IMDb datasets, TMDB, Hebrew/English Wikipedia and
OMDb, writes the site files (`site/home.json`, `site/index.json`, `site/watch/*`, `site/cat/*`) and the dataset
copies in `data/`. It runs every Sunday via `.github/workflows/weekly-update.yml`; TMDB/Wikipedia/OMDb answers are
cached on the `pipeline-cache` branch. README.md lists every step.

Title ids: `Q…` = Wikidata titles; `M…`/`S…` = Israeli movies/series added from TMDB (`scripts/tmdb_israeli.py`).

## Rules Nadav set (keep them)
- **Hebrew first**: the site opens in Hebrew; English only if the visitor picks it.
- **Own poster and name only**: a title shows only its OWN Hebrew title/poster, otherwise the English one —
  never borrowed from another title (e.g. an Israeli remake with the same name).
- **No title without a poster**: titles with no poster from any source are dropped (`scripts/drop_unknown.py`)
  and come back automatically if a poster appears later.
- **US/Israeli versions of the same show** (Survivor / הישרדות, The Office / המשרד) both stay, and each is found
  in search by the other's name (`search_alias`, `scripts/versions.py`, `data/versions.csv`). Same-name titles
  that are simply different works are left as they are.
- **Rows**: every row shows at most 18 titles plus a "Show all" card; full lists sorted by date or name are the
  only exception.
- **Home page**: starts straight from the poster rows. The big rotating banner was removed on 2026-12-29 (Nadav: adds little).
- **"For you" (בשבילך)**: the first home row, for visitors with 3+ marked titles (Discover picks + account likes). Same ranking as
  Discover (`rankTaste`), on the device, no AI call; kept in localStorage (`w2w:forYou`), redone when marks change and once a day. One line
  under the name says which marked titles it's based on; no reason on each poster. Others see a one-line invitation to Discover.
- **Years**: a series still running shows only its first year ("2023", never "2023–").
- **Titles**: no Wikipedia disambiguation notes in names ("(סרט)", "(סדרת טלוויזיה עתידית)", "(TV series)"):
  `scripts/clean_titles.py`.
- **Season table** on every series page (season, episodes, first/last episode date), like Wikipedia's
  "Series overview": English Wikipedia's table first (Nadav trusts it more, `scripts/enwiki_seasons.py`), TMDB as the
  fallback (`scripts/seasons.py`). English Wikipedia answers 429 from the cloud sandbox; it works from GitHub Actions
  and from Nadav's linked computer.
- **Only American and Israeli titles**, plus Nadav's hand-picked exceptions: titles not in English/Hebrew are removed
  unless Israeli, partly in English or made by an American company (`scripts/drop_foreign.py`). Exceptions he chose
  (Money Heist, big non-US series, BBC/UK nature documentaries) are listed in `data/keep_titles.csv` and added from
  TMDB by `scripts/tmdb_israeli.py`; to add more, append rows there (tmdb_type, tmdb_id).
- **Streaming services in the picker**: Netflix, HBO Max, Prime Video, Apple TV, Disney+ (Disney+ from its US catalog).
- **Likes** ("אהבתי", signed-in users only, `users/{uid}/likes` in Firestore): Ask AI gives about 25% weight to titles
  similar to the liked ones (TMDB co-recommendations from `site/taste/*.json`, `site/api/ask.js` LIKE_WEIGHT).
- **My list** can be sorted by streaming service (a title shows under every service it's on; the visitor's services first)
  and filtered by Netflix / Apple TV (subscription + store) / Disney+ / HBO Max (chips under the sort).
- **Phone layout**: no sideways page scrolling, no visible scrollbars. Since 2026-12-29 (liquid glass) the top bar fades and
  blurs the page under it and the bottom bar is a floating, clear (not frosted) glass capsule that keeps its full size while scrolling (before: solid top bar, bar flush to the bottom).
- **Liquid glass**: floating controls only (menu bar, top bar, menus, toast, AI box, phone title sheet), never on each poster in a
  row; text to read stays on solid backgrounds. The CSS block "Liquid glass" in `site/index.html` has the solid fallbacks.
- Design direction: "Marquee" palette (chosen 2026-10-31 to get away from the Stremio look): warm cinema black `#100d0a`, one amber accent `#ffb547` for actions only, white rating stars, IMDb yellow kept. Speech bubbles (from the logo) only in Discover and Ask AI. Design reviews: Claude docs "מה רואים: תוכנית עיצוב" and "מה רואים: בדיקת עיצוב 2".

## Working habits
- Test changes in a phone-sized browser (Playwright, 390×844) before pushing; check the Vercel deploy status after.
- Don't do things Nadav didn't ask for; when a choice is his (deleting data, design direction), ask first.
- Explain what changed in a few plain sentences, not code.
