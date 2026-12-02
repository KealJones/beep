#!/usr/bin/env bash
# Starts llama.cpp's llama-server with the app's LFM3 1.7B file for `beep eval run --backend local`. Downloads the
# file first (fetch-lfm3.sh). The app's window: 6,000 tokens, one slot, no context shift. The eval sends core's own
# prompt text and token ids to /completion, so llama.cpp's chat template never runs.
#   evals/scripts/lfm3-server.sh            # foreground, on port 8080
#   PORT=8081 THREADS=4 evals/scripts/lfm3-server.sh
# Mac: `brew install llama.cpp` (Metal, every layer on the GPU). Linux: llama-server on PATH or LLAMA_SERVER=/path.
set -euo pipefail
gguf="$("$(dirname "$0")/fetch-lfm3.sh")"
server="${LLAMA_SERVER:-llama-server}"
command -v "$server" >/dev/null || { echo "No llama-server. On a Mac: brew install llama.cpp. Elsewhere build llama.cpp and set LLAMA_SERVER." >&2; exit 1; }
args=(-m "$gguf" -c 6000 -np 1 --no-context-shift --host 127.0.0.1 --port "${PORT:-8080}")
if [ "$(uname -s)" = Darwin ]; then
  args+=(-ngl 99)
else
  args+=(-ngl 0 -t "${THREADS:-$(nproc)}")
fi
"$server" --version >&2 || true
exec "$server" "${args[@]}"
