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

A preregistered head-to-head against Claude Code on five held-out [BEAM](https://arxiv.org/abs/2510.27246) "500K" conversations, 0.67 to 1.01 million Claude tokens each. Claude Opus 5.5 answered all 100 questions in every setup; GPT-6 Luna judged blind, and Claude Sonnet 5.5 rejudged everything and reached the same verdicts.

| Setup | Score | Cost per correct answer |
| --- | --- | --- |
| **Beep** | **82.3%** | **$0.16** |
| Claude Code with auto-memory | 81.9% | $0.65 |
| Claude Code with search over the log | 81.0% | $0.63 |
| Claude Code as it ships (auto-compact) | 72.3% | $1.15 |

A tie with Claude Code's best setups and a 10-point win over compaction, at about a quarter of the cost (20 to 25× less with nothing cached). Five conversations is a small sample, and only the memory piece is benchmarked.

- [The short version](https://kealjones.com/beep/blog/intro/) · [the full write-up](https://kealjones.com/beep/blog/research/) · [the technical report](https://kealjones.com/beep/blog/report/)
- Raw numbers, tables and how to rerun it: [evals/results/beam-500K.md](evals/results/beam-500K.md) and [PREREGISTRATION.md](PREREGISTRATION.md)

## Try it

**In the browser:** [kealjones.com/beep](https://kealjones.com/beep/). Paste a Claude API key, or pick LFM3 1.7B to run on your own device for free (a ~1 GB download; needs WebGPU: recent Chrome, Edge or Safari). Your chats stay in your browser unless you turn on GitHub sync.

**In the terminal** (Node 22.6+, a Claude API key):

```sh
git clone https://github.com/KealJones/beep && cd beep && npm install
ANTHROPIC_API_KEY=… npm run cli -- chat
```

## Status

Early, but the core works end to end, and the web app runs the same packet code as the evals.

| Step | What | State |
| --- | --- | --- |
| 1 | Eval harness, canary set and scorer, run from the CLI | LongMemEval harness, free recall and should-be-empty scorers, a bad-query set, and the nightly R&D loop are built. The real-chat runner is built and waits on the private chats being run locally; canaries are waiting on a real chat export |
| 2 | Core log, session splitter and sorter | turn log with permanent IDs, 30-minute sessions and the size-based splitter built (spans and links aren't); topics are named by the reply model as `area / thread`, merged by Potion and faded by time ([results](evals/results/topic-sort.md)), with a status line per thread, shown in the sidebar as status pages and in a welcome-back note after a long gap, not used by the packet's retrieval yet |
| 3 | Packet builder v1 on a frontier model, tuned until it beats compaction | built: hybrid BM25, unit gate, registers (rules, open offers and their lifecycle, results, corrections, updates), resolver, interest notes, code lookup. On BEAM-500K it beats Claude Code's auto-compact by 10 points and matches its search and auto-memory setups ([results](evals/results/beam-500K.md)) |
| 4 | Web app on the same core | chat with packets, tools, hooks from your rules, side threads, voice and GitHub sync, live at [kealjones.com/beep](https://kealjones.com/beep/) |
| 5 | Small-model track with ~3K-token packets | a small-local profile is measured in the recall evals; the web app runs LFM3 1.7B on the device through [Tilde](https://github.com/KealJones/tilde), which the evals can't run yet |
| 6 | Mac app, only if the web app hits a wall | maybe |

Evidence so far: hand-built packets let a frontier model pass 12/12 recall tests at about 7% of the words of the full history. Automated packets with a 1.7B model passed 1 to 3 of 12. The idea holds; the packet builder is the hard part. See [docs/research/context-packet-experiments.md](docs/research/context-packet-experiments.md).

## Layout

```
packages/
  core/        the engine: log, splitter, sorter, registers, packet builder
apps/
  cli/         command-line front end: the evals, and a terminal chat
  web/         bare-bones chat page, deployed to GitHub Pages
evals/         replay harness, canaries, scorer; real chat data stays out of git
docs/
  plan.md            what we're building and in what order
  architecture.md    how a turn works, end to end
  decisions.md       decisions made, with dates
  open-questions.md  what's still undecided
  research/          experiments, prior art, providers, ideas
```

One shared core with thin front ends. The CLI comes first because phase 1 is evals; a web app comes next. Other front ends may live in their own repos later and depend on `@beep/core`.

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
