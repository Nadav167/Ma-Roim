#!/usr/bin/env bash
# Rebuild the whole catalog from the sources and publish it. Run from the repo root.
# Used every week by .github/workflows/weekly-update.yml; can also be run by hand.
#   FRESH=1 (default)  re-query Wikidata, re-download IMDb, refetch where-to-watch, refresh recent titles
# Needs .secrets/tmdb_token (and optionally .secrets/omdb_key).
set -euo pipefail
FRESH=${FRESH:-1}
step() { echo; echo "=== $(date -u +%H:%M:%S) $*"; }
mkdir -p raw/imdb raw/tmdb out data

if [ "$FRESH" = 1 ]; then
  step "Fresh sources"
  rm -rf raw/stage1 raw/stage2 raw/items.json raw/scores.json
  rm -f raw/tmdb/providers.jsonl
  for f in title.basics title.ratings title.principals name.basics; do
    curl -sSfL --retry 3 -A "MaRoimDataset/0.1" -o "raw/imdb/$f.tsv.gz" "https://datasets.imdbws.com/$f.tsv.gz"
  done
  python3 scripts/weekly_prune.py
fi

step "Wikidata titles";          python3 scripts/stage1.py; python3 scripts/stage2.py
step "IMDb join";                python3 scripts/build.py
step "Israeli titles from TMDB"; python3 scripts/tmdb_israeli.py; cp out/ma_roim_titles.json raw/base_titles.json
step "TMDB details";             python3 scripts/tmdb_enrich.py; python3 scripts/tmdb_search_fill.py; python3 scripts/merge_tmdb.py
step "Israeli by language";      python3 scripts/languages.py
step "Clean titles, foreign titles"; python3 scripts/clean_titles.py; python3 scripts/drop_foreign.py
step "More posters";             python3 scripts/hewiki_posters.py; python3 scripts/hewiki_apply.py; python3 scripts/wikidata_posters.py; python3 scripts/enwiki_posters.py; python3 scripts/omdb_posters.py; python3 scripts/drop_unknown.py
step "Critics' scores";          python3 scripts/scores.py
step "Cast and crew";            python3 scripts/cast.py; python3 scripts/people_he.py; python3 scripts/people_photos.py
step "Tags and trailers";        python3 scripts/tags.py; python3 scripts/trailers.py
step "Where to watch";           python3 scripts/providers.py; python3 scripts/networks.py; python3 scripts/us_services.py
step "Seasons";                  python3 scripts/enwiki_seasons.py; python3 scripts/seasons.py
step "Versions of the same show"; python3 scripts/versions.py
step "Liked also liked (Discover)"; python3 scripts/tmdb_recs.py
step "Site files";               python3 scripts/watch_files.py; python3 scripts/site_catalog.py
step "Dataset copies"
gzip -9 -c out/ma_roim_titles.json > data/titles.json.gz
gzip -9 -c out/ma_roim_titles.csv > data/titles.csv.gz
cp out/same_name_review.csv out/hewiki_poster_review.csv data/

step "Catalog files (site/cat)"; python3 scripts/static_catalog.py
step "Done: $(python3 -c 'import json;print(len(json.load(open("out/ma_roim_titles.json"))))') titles"
