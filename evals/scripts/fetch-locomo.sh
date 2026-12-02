#!/usr/bin/env bash
# Downloads LoCoMo (locomo10.json) into evals/data/locomo/ and checks it byte for byte.
# Source: https://github.com/snap-research/locomo (CC BY-NC 4.0), pinned to one commit.
set -euo pipefail
dir="$(cd "$(dirname "$0")/.." && pwd)/data/locomo"
mkdir -p "$dir"
base="https://raw.githubusercontent.com/snap-research/locomo/3eb6f2c585f5e1699204e3c3bdf7adc5c28cb376/data"
file=locomo10.json
sha=79fa87e90f04081343b8c8debecb80a9a6842b76a7aa537dc9fdf651ea698ff4
check() { echo "$sha  $dir/$file" | sha256sum -c --status - ; }
fetch() { curl -fL --retry 3 -o "$dir/$file.part" "$base/$file"; mv "$dir/$file.part" "$dir/$file"; }
# A file left by an interrupted download fails the check: fetch it again instead of keeping it.
if [ -f "$dir/$file" ] && ! check; then echo "$file is damaged (wrong checksum); downloading it again."; rm -f "$dir/$file"; fi
[ -f "$dir/$file" ] || fetch
check || { echo "$file still doesn't match its checksum after downloading." >&2; exit 1; }
echo "$file: OK"
