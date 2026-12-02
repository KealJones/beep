#!/usr/bin/env bash
# Puts the app's exact LFM3 1.7B file into Ollama as `lfm3-beep` (no library tag: those can be another quant or
# revision). No TEMPLATE: the eval sends core's own prompt text with raw: true. num_ctx 8192, not 6,000: Ollama has no
# tokenize endpoint, so the eval counts a prompt by reading it, and a 6,000 window would cut a long prompt before it's
# counted. Core still holds every call to 6,000. Needs Ollama running (the app, or `ollama serve`).
set -euo pipefail
gguf="$("$(dirname "$0")/fetch-lfm3.sh")"
command -v ollama >/dev/null || { echo "No ollama on PATH. Install it from ollama.com." >&2; exit 1; }
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
printf 'FROM %s\nPARAMETER num_ctx 8192\n' "$gguf" > "$tmp/Modelfile"
ollama create "${MODEL:-lfm3-beep}" -f "$tmp/Modelfile"
echo "Ready: ${MODEL:-lfm3-beep}. Ollama $(ollama --version 2>/dev/null | tail -1)" >&2
