<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/brand/beep-wordmark-light.svg">
    <img src="docs/brand/beep-wordmark.svg" alt="Beep" width="240">
  </picture>
</h1>

One endless Claude chat that never compacts.

A normal chat resends the whole conversation every turn until it has to be summarized, and summaries lose things: a standing rule, a date that changed, a decision from last week. Beep never sends the transcript. Every turn, the model gets a fresh, small **context packet** built from a lossless log of everything said: your rules, the state of the threads the new message touches, and the raw words from the past that matter.

The packet is built before the model reads a word, with no model deciding what to fetch. The idea is bigger than memory: hand the model what it needs before it has to ask. Memory is the first piece that's been measured.

## Results

A preregistered head-to-head against Claude Code on five held-out [BEAM](https://arxiv.org/abs/2510.27246) "500K" conversations, 0.67 to 1.01 million Claude tokens each. Measured on Beep v0.1.0 ([CHANGELOG](CHANGELOG.md) says what's changed since). Claude Opus 5.5 answered the same 100 questions in every setup (a safety filter blocked one of Beep's as a false positive, so its comparisons use 99); GPT-6 Luna judged blind, and Claude Sonnet 5.5 rejudged everything and reached the same verdicts.

| Setup | Score | Cost per correct answer |
| --- | --- | --- |
| **Beep** | **82.3%** | **$0.16** |
| Claude Code with auto-memory | 81.9% | $0.65 |
| Claude Code with search over the log | 81.0% | $0.63 |
| Claude Code as it ships (auto-compact) | 72.3% | $1.15 |

A tie with Claude Code's best setups and a 10-point win over compaction, at about a quarter of the cost (20 to 25× less with nothing cached). Five conversations is a small sample, and only the memory piece is benchmarked.

- [The short version](https://kealjones.com/beep/blog/intro/) · [the full write-up](https://kealjones.com/beep/blog/research/) · [the technical report](https://kealjones.com/beep/blog/report/)
- Raw numbers, tables and how to rerun it: [evals/results/beam-500K.md](evals/results/beam-500K.md) and [PREREGISTRATION.md](PREREGISTRATION.md)
- Every answer and judge verdict: [evals/results/beam-500K-raw](evals/results/beam-500K-raw). `python3 evals/scripts/beam-pool.py evals/results/beam-500K-raw/judged-luna.jsonl` rebuilds the table without calling a model

## Try it

**In the browser:** [kealjones.com/beep](https://kealjones.com/beep/). Paste a Claude API key, or pick LFM3 1.7B to run on your own device for free (a ~1 GB download; needs WebGPU: recent Chrome, Edge or Safari). Your chat history is stored in your browser, and in a private GitHub repo of yours if you turn on sync. With Claude, each message and its packet are sent to Anthropic; with LFM3, your chats never leave the device. Anonymous crash and usage reports (never your messages, replies or files) are on by default; turn them off in Settings → Privacy.

**In the terminal** (Node 22.6+, a Claude API key):

```sh
git clone https://github.com/KealJones/beep && cd beep && npm install
ANTHROPIC_API_KEY=… npm run cli -- chat
```

## Status

The packet works end to end in the browser and the terminal, and the web app runs the same packet code as the evals. Only the memory piece is benchmarked so far; code lookups and the on-device LFM3 track are built but not measured yet. Where each step stands is in [docs/plan.md](docs/plan.md#where-each-step-stands).

## Layout

```
packages/
  core/        the engine: log, splitter, sorter, registers, packet builder
apps/
  cli/         command-line front end: the evals, and a terminal chat
  web/         the web app, deployed to GitHub Pages
evals/         replay harness, canaries, scorer; real chat data stays out of git
docs/
  plan.md            what we're building and in what order
  architecture.md    how a turn works, end to end
  decisions.md       decisions made, with dates
  open-questions.md  what's still undecided
  research/          experiments, prior art, providers, ideas
```

One shared core with thin front ends: the CLI runs the evals and a terminal chat, and the web app runs the same packet code. Other front ends may live in their own repos later and depend on `@beep/core`.

## Running

Requires Node 22.6 or newer.

```sh
npm install
npm run cli                                             # one endless Claude Code session (needs Claude Code, logged in)
npm run cli -- help
npm run cli -- chat                                     # chat in the terminal, on your Claude plan through `claude -p`
npm run cli -- chat --once "hi"                         # one turn, then exit
ANTHROPIC_API_KEY=… npm run cli -- chat                 # the same, on the API instead
```

`beep` on its own wraps Claude Code: each message runs as a fresh `claude -p` that gets the packet in place of the transcript, so it never compacts and a turn costs about the same on day 30 as on day 1. Claude Code does the work with its own tools, settings and permission prompts on your plan. The history lives in `~/.beep`, so `beep` from any folder picks the same chat back up, working in the folder you ran it from. Each turn shows its tokens and cost at list prices, and the chat's running total next to what one long session would cost. Anything after `--` goes to `claude`, like `beep -- --permission-mode acceptEdits`.

With no API key, `beep chat` runs every model call through Claude Code (`claude -p`, installed and logged in), the same backend the BEAM evals use, so it counts against your plan's usage limits instead of billing per token. Web search and fetch need the API.

`beep chat` runs the web chat's own turn code (same profile, packet, prompt and tools) and keeps everything in `~/.beep` (or `--dir`): the turn log and packets as the browser keeps them (a `history.json` from before the turn log moves in on first run), each turn's whole record as the GitHub sync writes it, and the shell's `/home` and `/repos`. `--packet` shows each turn's whole packet; `--ask ask|risky|auto` sets when it asks before a tool call (risky by default, as in the web app). Its tools ask before reaching a local or private network address under every preset. One chat per folder at a time.

## License

[Apache-2.0](LICENSE)
