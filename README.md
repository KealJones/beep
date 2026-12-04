<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/brand/beep-wordmark-light.svg">
    <img src="docs/brand/beep-wordmark.svg" alt="Beep" width="240">
  </picture>
</h1>

One endless chat that never compacts.

A normal chat resends the whole conversation every turn until it has to be summarized, and summaries lose things: a standing rule, a date that changed, a decision from last week. Once a chat gets long, Beep stops sending the transcript. Every turn, the model gets a fresh, small **context packet** built from a lossless log of everything said: your rules, the state of the threads the new message touches, and the raw words from the past that matter.

The bet: a good packet beats classic compaction, and matches the full long conversation on recall, at a fraction of the tokens. It's built for every model: Claude gets cheaper turns, and small local models get the short, clean context they need to stay sharp.

## Status

Early, but the core works end to end. The packet builder runs in the web app every turn and is tuned on a LongMemEval dev slice. A free recall check on 100 held-out questions held its recall, and at the same tokens it still beats plain BM25 retrieval by 12 to 15 points ([results](evals/results/longmemeval-s-heldout100-check.md)). It hasn't been scored against compaction with a real reader yet.

| Step | What | State |
| --- | --- | --- |
| 1 | Eval harness, canary set and scorer, run from the CLI | LongMemEval harness, free recall and should-be-empty scorers, a bad-query set, and the nightly R&D loop are built. The real-chat runner is built and waits on the private chats being run locally; canaries are waiting on a real chat export |
| 2 | Core log, session splitter and sorter | turn log with permanent IDs, 30-minute sessions and the size-based splitter built (spans and links aren't); topics are named by the reply model as `area / thread`, merged by Potion and faded by time ([results](evals/results/topic-sort.md)), with a status line per thread, shown in the sidebar as status pages and in a welcome-back note after a long gap, not used by the packet's retrieval yet |
| 3 | Packet builder v1 on a frontier model, tuned until it beats compaction | built: hybrid BM25, unit gate, registers (rules, open offers and their lifecycle, results, corrections, updates), resolver, interest notes, code lookup. Beating compaction isn't shown yet |
| 4 | Web app on the same core | chat with packets, tools, hooks from your rules, side threads, voice and GitHub sync, live at [kealjones.com/beep](https://kealjones.com/beep/) |
| 5 | Small-model track with ~3K-token packets | a small-local profile is measured in the recall evals; the web app runs LFM3 1.7B on the device through [Tilde](https://github.com/KealJones/tilde), which the evals can't run yet |
| 6 | Mac app, only if the web app hits a wall | maybe |

Evidence so far: hand-built packets let a frontier model pass 12/12 recall tests at about 7% of the words of the full history. Automated packets with a 1.7B model passed 1 to 3 of 12. The idea holds; the packet builder is the hard part. See [docs/research/context-packet-experiments.md](docs/research/context-packet-experiments.md).

## Timeline

Some of these ideas have since shown up elsewhere, so for the record (dates are commits):

- **Nov 25, 2026**: repo started on the one-endless-chat idea ([08dea89](https://github.com/KealJones/beep/commit/08dea89)).
- **Nov 27, 2026**: side threads. Branch off any message, talk it out, and the wrap-up lands back in the main chat. Every word said in the thread stays in the main chat's searchable history, so packets and search can still reach it ([78f8705](https://github.com/KealJones/beep/commit/78f8705)).
- **Dec 4, 2026**: Claude's new projects launched, running your asks as parallel threads from one chat.

Same instinct, different bet: Beep has no projects or separate chats at all. Everything is one conversation, and the packet pulls in whatever each turn needs.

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
npm run cli -- help
ANTHROPIC_API_KEY=… npm run cli -- chat                 # chat in the terminal
ANTHROPIC_API_KEY=… npm run cli -- chat --once "hi"     # one turn, then exit
```

`beep chat` runs the web chat's own turn code (same profile, packet, prompt and tools) and keeps everything in `~/.beep` (or `--dir`): the turn log and packets as the browser keeps them (a `history.json` from before the turn log moves in on first run), each turn's whole record as the GitHub sync writes it, and the shell's `/home` and `/repos`. `--packet` shows each turn's whole packet; `--ask ask|risky|auto` sets when it asks before a tool call (risky by default, as in the web app). Its tools ask before reaching a local or private network address under every preset. One chat per folder at a time.

## License

[Apache-2.0](LICENSE)
