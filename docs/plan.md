# Plan

## Thesis

Beep is one endless chat that never compacts. Each turn, the model gets a fresh, small context packet built from a lossless log of everything said. It wins if it beats classic compaction and matches the full long conversation on recall, at a fraction of the tokens.

## Why it can work

Hand-built packets with a frontier model passed 12/12 recall tests at about 7% of the words of the full history. Automated packets with a small model (LFM3 1.7B) passed 1 to 3 of 12. The idea holds, and the packet builder is the hard part. Details in [research/context-packet-experiments.md](research/context-packet-experiments.md).

## Decided

- **Model:** frontier first, on Claude API credits. A small model is a later track.
- **Small-model packet:** about 3K tokens, since 3K is already over half a small model's context. This is the small local profile's default budget.
- **Phase 1:** evals first, as goal posts every packet change is judged against.
- **Shape:** one shared core engine with thin front ends. Command line first, web app next, Mac app last if ever.
- **Repo:** its own repo, so the git history shows how it evolved.
- **Providers:** Claude on your own Anthropic key, or LFM3 1.7B on the device, on WebGPU through Tilde, with no key. Web search and fetch are Anthropic's own on Claude, and run through Squiggle's relay on LFM3. Other providers come back only once they've been tested.
- **Every packet source is also a model tool:** labels, references, past questions and answers, open loops, registers, chat search, memory, facts and files. The packet is a head start, never the only path, so the model can look things up itself when the packet looks incomplete, irrelevant or wrong. Every packet also carries a one- or two-line notice that earlier history was left out, how far back it goes, and that the tools can search it. A tool call right after the packet is logged as a packet miss.
- **Labels on every message:** a message can carry more than one topic label. Negative replies ("no", "that didn't work", "not that one") mark the idea or answer they reply to as rejected or superseded, so the packet leaves it out. Tagging rides on the reply call or a tiny classifier, never a separate model call per message. Labels stay only if they beat plain retrieval in the evals.

- **Every model, set per model profile.** Beep is for all models, not just Claude. Each profile sets the raw-turn window, when packets switch on (from turn one if wanted), the packet token budget, whether the retrieval gate runs, and which tools the model gets. Two default profiles:
  - **Claude:** long windows. The win is token cost.
  - **Small local, e.g. LFM3 1.7B:** short, de-duplicated context with junk turns dropped, since small models fall apart on long, repetitive context. Caching is about speed here (reusing the prompt prefix's KV cache, as in llama.cpp), not cost.
- **Normal chat first, then packets.** A chat runs as a plain chat until its history crosses the profile's threshold, then switches to packets. After that, a gate decides on each turn whether retrieval runs at all. A turn that needs nothing gets the rules, the recent turns and the new message. The evals find the threshold for each model.
- **The last few turns always ride along raw,** so a follow-up like "and that one?" never depends on retrieval. How many is set per profile.
- **Fixed prompt order:** stable system prompt and tools first, then the packet, then the recent turns and the new message, so the cached prefix never breaks.
- **Minimal sufficient context:** the smallest packet that still has what's needed. The budget is a ceiling, not a target: the builder stops adding items once the next one is unlikely to help (a confidence cutoff set per profile), and drops duplicates and filler. Every change is judged on recall against packet size, so shrinking never comes at recall's expense.
- **Whole units in the packet:** retrieved history comes in as whole segments, and code as whole functions or blocks, never trimmed snippets. Each profile caps unit size; a turn too long for the cap splits at paragraph breaks and is marked as part of a longer turn, never cut mid-line. A quoted file line needs proof: a path:line you typed or an exact symbol match, re-read fresh from disk every turn.
- **Interest notes.** Any time the user expresses interest or a preference, or changes one ("my favorite", "obsessed with", "I've been loving", "switched to", "I'm into"), the harness saves a dated note: topic, value, date and source turn. The newest value wins and older ones stay as history, so the packet can answer with one line. Two paths get built and compared: a background noter that runs after each saved turn, and a remember tool the model can call mid-turn. The default to test is the noter always on, with the tool for explicit asks. Judged on knowledge-update and preference recall, and on how often a note is saved for something that wasn't real interest.
  - **Built:** the rule noter, and the remember tool (in the web chat and the eval reader). Not built: the model noter, since it costs a model call per turn.
  - **How the three get compared:** the same reader run, three arms that differ only in where notes come from: rule noter alone (today's packet), rule noter plus the remember tool, and rule noter plus a model noter run once per saved user turn. Scored on note recall and all-evidence for knowledge-update and preference questions, should-be-empty false inclusions, note precision on a hand-labeled sample per arm, and the extra cost per turn (the model noter's calls; the tool's calls and the tokens its definition adds). LongMemEval can't score the tool: 6 of 12,247 dev user turns ask the assistant to remember anything, none of them evidence (`loop/interest-notes.ts --asks`), so its run needs a labeled set of chats with explicit asks and later questions on them, written fresh, not taken from held-out. The model noter is worth building only if it beats the rule noter on recall at a precision and per-turn cost the tool alone can't match.
- **The model's own recent answers go in the registers,** so it doesn't contradict what it said a few turns ago.
- **The resolver can say "unsure"** instead of guessing, and a tiny trained resolver gets tested behind the rules, since rules alone miss about a third of follow-ups.
- **Every packet says it's a best guess.** One fixed line says the packet is the builder's best guess and not to rely on anything that looks wrong, but to use the tools instead. Each item carries a confidence score, its source, its date and why it was pulled in. The line is tested on and off per model, since it could also make a model ignore good context.
- **A trick eval set,** built to fool the packet: sloppy and paraphrased wording, exact wording that still pulls the wrong thing, stale or superseded facts, near-duplicate or misnamed names, questions with no answer anywhere, and distractor segments. Scored on both large and small models.
- **Evals get a no-packet arm** (only the message and the tools), plus a harm rate and a wasted-lookup count next to recall. Raw-turn window and switch threshold are swept per model.

The full log, with dates and what each decision replaced, is in [decisions.md](decisions.md). The evidence behind the packet-shape decisions is in [research/prefetch.md](research/prefetch.md).

## Build order

1. **Evals.** Replay harness, canary set and scorer, run from the command line. First milestone: one real chat scored on all four arms (packet, compaction, full chat, no packet). See [evals/README.md](../evals/README.md).
2. **Core log.** Append-only log, session splitter, sorter.
3. **Packet builder v1** on a frontier model, tuned against the evals until it beats compaction. The first packet is plain retrieval plus pinned rules with no sorter; the sorter has to beat that baseline to earn its place. Retrieval runs gate, resolver, registers, hybrid search over topic segments, then filter and fit (see [architecture.md](architecture.md#retrieval-order)). The Claude and small local profiles are tuned separately. Each builder is tested with a ladder of readers, so builder and reader are measured separately.
4. **Web app.** The first real chat screen, on the same core.
5. **Small-model track.** About 3K-token packets, free model paths first.
6. **Mac app.** Last, only if the web app hits a wall.

After a week of real use: real-time sorting, auto-captured rules, resurfacing, automatic merge and split, retroactive corrections. Side threads, hooks, the sidebar with status pages, and the welcome-back note are built.

## Who builds what

| Piece | Approach | Why |
| --- | --- | --- |
| Data formats: log, IDs, spans, links | Designed carefully, reviewed by hand | Least reversible decision |
| Sorter, merge and split | Strongest available model | Novel; no known answer |
| Packet builder and retrieval baseline | Strongest available model | Judgment about what goes in each turn |
| Status lines, welcome-back, rule capture | Strongest available model | Product judgment |
| Eval scoring spec | Written by a person, with model help | The builder shouldn't grade its own work |
| Chat UI, log writer, sync | Faster model | Plumbing |
| Export importer, interleaver, sentence splicer | Faster model | Scripting |

## Biggest risk

Sorter accuracy, and "where we left off" labels drifting. The welcome-back note and the sidebar's status pages were built before the sorter was proven on real transcripts, on the reply model's own names and status lines; how often those drift or fragment isn't measured yet.

## Where each step stands

As of December 2026 (moved here from the README).

| Step | What | State |
| --- | --- | --- |
| 1 | Eval harness, canary set and scorer, run from the CLI | LongMemEval harness, free recall and should-be-empty scorers, a bad-query set, and the nightly R&D loop are built. The real-chat runner is built and waits on the private chats being run locally; canaries are waiting on a real chat export |
| 2 | Core log, session splitter and sorter | turn log with permanent IDs, 30-minute sessions and the size-based splitter built (spans and links aren't); topics are named by the reply model as `area / thread`, merged by Potion and faded by time ([results](evals/results/topic-sort.md)), with a status line per thread, shown in the sidebar as status pages and in a welcome-back note after a long gap, not used by the packet's retrieval yet |
| 3 | Packet builder v1 on a frontier model, tuned until it beats compaction | built: hybrid BM25, unit gate, registers (rules, open offers and their lifecycle, results, corrections, updates), resolver, interest notes, code lookup. On BEAM-500K it beats Claude Code's auto-compact by 10 points and matches its search and auto-memory setups ([results](evals/results/beam-500K.md)) |
| 4 | Web app on the same core | chat with packets, tools, hooks from your rules, side threads, voice and GitHub sync, live at [kealjones.com/beep](https://kealjones.com/beep/) |
| 5 | Small-model track with ~3K-token packets | a small-local profile is measured in the recall evals; the web app runs LFM3 1.7B on the device through [Tilde](https://github.com/KealJones/tilde), which the evals can't run yet |
| 6 | Mac app, only if the web app hits a wall | maybe |

Evidence so far: hand-built packets let a frontier model pass 12/12 recall tests at about 7% of the words of the full history. Automated packets with a 1.7B model passed 1 to 3 of 12. The idea holds; the packet builder is the hard part. See [docs/research/context-packet-experiments.md](docs/research/context-packet-experiments.md).
