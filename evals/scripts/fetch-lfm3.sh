#!/usr/bin/env bash
# Downloads LFM3 1.7B, the exact file the web chat runs (apps/web/src/local.ts: LiquidAI's QAD Q4_0 at a pinned
# revision, 1.05 GB), into evals/data/lfm3/ and checks its size and sha256. Prints the path.
set -euo pipefail
dir="$(cd "$(dirname "$0")/.." && pwd)/data/lfm3"
mkdir -p "$dir"
file=LFM3-1.7B-QAD-Q4_0.gguf
url="https://huggingface.co/LiquidAI/LFM3-1.7B-GGUF/resolve/cd0c74c575b5c416f3011b5b4c298077f26ca8c2/$file"
bytes=1049615680
sha=43a7d09a0e9cba91b63eb7052488b9564569bddfd65754d2e426465e572a7452
size() { wc -c < "$1" | tr -d ' '; }
if [ ! -f "$dir/$file" ] || [ "$(size "$dir/$file")" != "$bytes" ]; then
  echo "Downloading $file (1.05 GB)..." >&2
  curl -fL --retry 3 -C - -o "$dir/$file.part" "$url"
  [ "$(size "$dir/$file.part")" = "$bytes" ] || { echo "Got $(size "$dir/$file.part") bytes, not $bytes. Delete $dir/$file.part and try again." >&2; exit 1; }
  mv "$dir/$file.part" "$dir/$file"
fi
sum() { if command -v sha256sum >/dev/null; then sha256sum "$1"; else shasum -a 256 "$1"; fi | cut -d' ' -f1; }
[ "$(sum "$dir/$file")" = "$sha" ] || { echo "$file doesn't match its sha256, so it was deleted. Run this again." >&2; rm -f "$dir/$file"; exit 1; }
echo "$dir/$file"
