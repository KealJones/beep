#!/usr/bin/env bash
# Downloads the static embedding models (model2vec, MIT) into evals/data/models/<name>/ and checks them by sha256.
# Source: huggingface.co/minishlab. Reads this repo's models-static-embedders release first, since it holds the exact
# files the sums pin (filled by .github/workflows/mirror-embedders.yml, which records each model's revision in the
# release notes), then huggingface.co.
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
mirror="https://github.com/KealJones/beep/releases/download/models-static-embedders"
sums="$root/scripts/embedders.sha256"
while read -r sha file; do
  # An argument fetches only that model.
  case "$file" in "${1:-}"*) ;; *) continue ;; esac
  name="${file%%--*}"; f="${file#*--}"
  dir="$root/data/models/$name"; mkdir -p "$dir"
  ok() { echo "$sha  $dir/$f" | sha256sum -c --status - ; }
  # A file left by an interrupted download fails the check: fetch it again instead of keeping it.
  if [ -f "$dir/$f" ] && ! ok; then echo "$name/$f is damaged (wrong checksum); downloading it again."; rm -f "$dir/$f"; fi
  if [ ! -f "$dir/$f" ]; then
    { curl -fL --retry 3 -o "$dir/$f.part" "$mirror/$file" \
      || curl -fL --retry 3 -o "$dir/$f.part" "https://huggingface.co/minishlab/$name/resolve/main/$f"; } && mv "$dir/$f.part" "$dir/$f"
  fi
  ok || { echo "$name/$f still doesn't match its checksum after downloading." >&2; exit 1; }
  echo "$name/$f: OK"
done < "$sums"
