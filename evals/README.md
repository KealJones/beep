# Evals

Phase 1. These are the goal posts: every packet builder is judged here before anything else gets built on it.

## The question

Does a fresh packet each turn remember as well as the alternatives, for fewer tokens?

The benchmark is **Beep versus compaction**, not versus a huge context window. A million tokens only delays the problem. The win is never reaching the moment where you have to say "reread our transcript" or "look at our past chats".

## Five arms (plus packet variants), same replayed chats

| Arm | What the model sees each turn |
| --- | --- |
| `packet` | Exactly what the web chat sends (core's `messagePrompt` with the shipped profile): a `<packet>` block with the notice, rules and registers and the history the packet's search found (plus a Code section when the message names code), then the question. The reader can run `search_history` itself on top. Built on every question, like the app; there's no `switchAt` fallback to the whole chat. Before it, the look-back reads each session of the history once, as the app does when a session goes quiet (one Claude Haiku call per session, purpose `look-back`, shared by every question on the same history), and its notes and rules go in the packet as the app's do; not with a local reader, since the app runs it only on Claude |
| `compaction` | The running transcript, summarized whenever it passes a budget (the classic approach), with no tools |
| `compaction-search` | The same summary plus the lookup tools |
| `full` | The plain full long conversation, as long as it fits. On `--backend claude-cli` the transcript goes in once per conversation, in saved session turns of about a chat each (~350K characters; one big turn was counted as ~1M tokens and refused on 500K), the last with a one-line "my question comes next" and compaction pushed past it with `--autocompact 1000k`), and each question asks on a fork, so the history is read from cache; as one fresh message per question it was rewritten every time |
| `bare` | Only the new message and the lookup tools, no packet. Shows what the packet saves and when it hurts |

Three packet variants run only when `--arms` names them. Each changes one thing, so pair it against `packet`:

| Arm | What changes from `packet` |
| --- | --- |
| `packet-tools` | Ablation, not what the app runs: the same packet with its lookups as real tool calls after the message (`packetAs: "tools"`) instead of sections of the `<packet>` block. For now the prefetched `search_history` call holds only the search tool's top `searchResults` units (3 on claude, 1 on small-local), not the packet's budgeted retrieval, so it also cuts how much history the reader gets |
| `packet-notrust` | No "best guess" trust note (`trustNote: false`). The claude profile has it off since 2026-11-27, matching the web chat, so on claude this is the same as `packet` |
| `packet-norules` | No standing-rules register in the packet (`standingRules: false`); the `read_registers` tool still lists them. On the dev slice, 21 of 50 packets carry one on both profiles |
| `packet-noabout` | No about-you lines in the packet (`about` off, `packages/core/src/about.ts`); everything else as `packet`. |
| `packet-notools` | No tool calls at all (`maxToolRounds: 0`): the reader answers from what it was handed. With no search to open them, the packet also changes a little: its history notice says there's no search, and medium-confidence units come in whole instead of as pointer lines. |

### Where the evals still differ from the app

End-to-end evals have to match the app, or they measure something nobody runs. These are the known gaps, each one explicit until it's closed:

- **Web search and fetch:** the reader gets the web chat's system prompt and tools (core's `systemPrompt` and `toolDefs`), but `web_search` and `web_fetch` are Anthropic's server tools, which the API runs itself, so the harness can't answer them. The reader gets stand-ins with the same names ("Search the web." and "Read a web page.", plain client tools) that answer "web_search isn't available in this eval." `bash`, core's lookups (`search_history`, `recall`, `read_registers`, `resolve_reference`), `search_files`, `remember`, `add_hook` and `job_status` are the app's definitions as they are, and the lookups run through the same per-turn functions (core's `runLookup`).
- **Shell:** `bash` runs the web chat's own code (apps/web `runTool`) on an empty in-memory disk with no network. `curl`, `wiki`, `git clone` and `git push` can't reach anything, `gh` is signed out, and `node` has no sandbox under Node. The shell's `/tmp` is shared by questions running at the same time. LongMemEval has no files, so `search_files` answers "No files in /home or /repos.", as it would in the app with nothing saved.
- **Remember:** a `remember` call gets core's reply, but its note goes nowhere: each question is the last turn, so no later packet could show it.
- **Hooks:** the reader is offered `add_hook`, but no message in an eval question is the user's current one, so any rule it names is refused, and LongMemEval has no commands to hook. Which hooks fire for a command, in what order, and what `add_hook` accepts are covered by unit tests on the web chat's own shell.
- **Packet note:** the web chat adds a note to the packet listing open side threads. The evals have none, so their note is always empty.
- **Background jobs:** the web chat hands a turn the jobs still running and results not yet seen as a `job_status` call after the message (`messagePrompt`'s `jobs`). The evals run no jobs, so they never send one; the reader is offered `job_status` and `bash`'s `background`, and both answer that background jobs aren't available here.
- **Date:** the question's day goes where the web chat puts today's ("Today is 2023/05/30 (Tue)." at the end of the system prompt, core's `withToday`), its time of day dropped as the web chat names days; `evals/test/parity.test.ts` checks the packet arm's system prompt and messages against the web app's real request, on LongMemEval and on #30's real-chat fixture.
- **Model:** the reader defaults to Claude Haiku 5.5; the web chat lets you pick, Sonnet first. `--backend local` runs LFM3 1.7B, the on-device model (below).
- **Rounds:** the reader and the web chat run the same loop, core's `runTurn` (retries, the forced last round with `LAST_ROUND_NOTE`, fresh contexts when a round won't fit, and on small-local the checkpoint, plan and done tools, the budget line and the up-front note). The one setting that differs: the reader gets the profile's `maxToolRounds` tool rounds per context (3 on claude, 1 on small-local), and a `remember` call uses one like a search; the web chat has no round cap (only its hourly spending cap, the stop button and the cap of 4 fresh contexts a turn).
- **Reviewer gate:** off by default in the web chat and not run by the evals. With it on, a reply gets a Haiku check and maybe one revision pass that no eval measures. An arm for it would send core's `reviewRequest` through the run's client and give the reader one more round with `REVISE_NOTE`.
- **Open loops:** the packet's loop lines come from the same `messagePrompt`, but the evals pass no "keep it" or "start fresh" taps, and the benchmark's replies were written without those lines, so its offers never count as brought up: each question's packet can carry up to three never-answered offers from its latest chats, where the app would have moved them on. Offers skipped twice or idle for three chats archive, as in the app.
- **Topics:** every arm gets the app's topics note (with the status note on claude) and strips the hidden line from the answer with the app's `splitTopics`, and the packet arm gets the app's topic list. But LongMemEval's turns carry no topic names, so that list is always empty here, and the sidebar's done marks never apply.
- **Welcome back:** the packet arm asks for it like the app, but times the gap from the newest session's date, where the app uses its last API call's time. With no tagged turns in LongMemEval it never fires there, and the evals keep no last wildcard between questions, so the rotation is only covered by unit tests.
- **Window:** `packet` and `bare` readers are held to the profile's window, so a round that won't fit carries on in a fresh context as in the app. `full` and the compaction arms aren't: they're the goal posts, a reader with the whole history or the summary. The reader's window is counted with core's estimate (about 3.5 characters a token); the web chat counts the on-device model's real tokens.
- **Big outputs:** on small-local the app saves a tool output over a quarter of the window to `/tmp/out/<n>.txt` in its shell and gives the model the start, the end and the path. The reader's shell has nowhere to keep it (no `save`), so the same cut leaves the middle out instead. A `search_history` result on small-local is one unit of at most 400 tokens, so it never reaches the cut.
- **The last reply's calls:** the app sends the previous reply's call log as a `recent_calls` call. LongMemEval questions have no earlier tool calls, so the reader never gets one.
- **Providers:** the reader is Claude through the Anthropic SDK. The web chat can also run any OpenAI-compatible provider (core's `providers.ts`), with web search and fetch off and a system prompt that says so. No eval runs that path yet; its request mapping is covered by unit tests only.
- **On-device model (`--backend local`):** the web chat runs LFM3 1.7B in the browser through Tilde, which needs WebGPU (Node has none). The eval reader is the same core provider, `localProvider`: core's `toLFM3` renders the prompt, `fromLFM3` reads the calls, and the window check, the cut-off rule and the tools-off retry are core's. Only the token generator is swapped for a local server, sent core's prompt text with no server-side template, the app's GGUF (pinned revision, checked by sha256), the small-local profile and Tilde's sampling (the GGUF's temperature 0.1, top-k 50, repeat penalty 1.1 over the last 64 tokens, top-p 1, no min-p, in Tilde's order: penalty, top-k, temperature). What still differs:
  - **Kernels:** llama.cpp's (CPU, or Metal on a Mac) instead of Tilde's WebGPU ones. Tilde matches llama.cpp's top 5 and greedy tokens on its checks, so the logits agree to rounding, not bit for bit.
  - **Not greedy:** temperature 0.1, as the app samples, so two runs of a question can differ. Use `--repeats` for intervals that cover it.
  - **Window:** core holds every call to 6,000 tokens, as the app loads Tilde. llama.cpp rounds its own slot up to 6,144, and Ollama and LM Studio load at 8,192 (below), but no call reaches past 6,000.
  - **No snapshot:** Tilde's `snapshotAt` keeps the model's state at the end of each prompt so the next round reads only new tokens. The servers' prompt caches do the same job; it changes speed, not output.
  - **llama.cpp:** the closest match. Counts with `/tokenize` (the model's tokenizer, special tokens parsed as Tilde parses them) and sends those token ids to `/completion`, so the count is the prompt. Sampling is set field by field, other samplers off.
  - **Ollama:** no tokenize endpoint, so a prompt is counted by a one-token call's `prompt_eval_count` (the real call after it reuses the cache). That assumes the count covers the whole prompt, cached part included; a count too small to be the whole prompt stops the run with an error instead of passing a wrong window. Loaded at 8,192 so a too-long prompt is counted, not cut, before core rejects it. Ollama's own sampler runs top-k, temperature, top-p, min-p in its order, and its newer engine may ignore `repeat_penalty`. Checked only against a fake server here, not a real Ollama.
  - **LM Studio:** `/v1/completions` applies no prompt template (LM Studio's docs). No tokenize endpoint either, so it counts with a one-token completion's `usage.prompt_tokens`. `min_p` isn't a documented field (it's sent as 0; if ignored, LM Studio's own default applies) and `repeat_last_n` can't be set (its default is 64). Checked only against a fake server here, not a real LM Studio.
  - **A server that's down:** a refused or dropped connection, or a 408, 429 or 5xx, is tried again as the API client tries again (10 retries), with longer waits (1, 2, 4, 8, then 15 seconds, about 1.75 minutes in all) since the server may be loading the model. Each wait prints a line. One that still fails is an outage like the API's: left out of accuracy and counted in the Outages column, not scored as wrong.
  - **Arms:** only `packet`, its variants and `bare` run locally. `full` and compaction are goal posts with more history than 6K holds.
- **Real-chat replays:** the history is the exported chat's text turns (the exports drop tool calls, files and thinking), split into sessions at 30-minute gaps like the web chat's turn log, with session dates in UTC where the web chat shows local time. A turn without its own time takes the one before it.
- **Sessions:** the app splits its turn log into sessions at 30-minute gaps (core's `sessionsOf`) and passes `now`; the packet arm and the recall scorer pass the question's time as `now` (`askedAt`), so `messagePrompt` runs the same current-session rule (live under 30 minutes, the last reply raw, marked as old after a break). Real-chat replays are turn logs with times, so that rule picks their current session as in the app. LongMemEval and LoCoMo keep their own chats as sessions (the recall scorer depends on their ids), and their turns carry no times, so no chat is ever current and no turns ride along raw: each question opens a new chat.
- **Code lookup:** `loop/code-pathline.ts --packet` runs `messagePrompt` like the app. Its default mode scores `lookupSymbols` alone: a unit test of that piece, not the whole packet the app sends.

## Metrics

The full list we aim to track. The harness computes only what [What the harness does today](#what-the-harness-does-today) lists; the rest are planned.

| Metric | What it catches |
| --- | --- |
| Canary recall | Facts planted in old history, checked directly |
| False-memory rate | Confident claims about things never said, or rejected and superseded ideas brought back as current. Worse than forgetting. |
| Packet recall vs plain retrieval | If the answer lives in span X, is X in the packet? Tracked for the baseline and every sorter version. |
| Packet misses | Model tool calls right after the packet, a sign it was missing or wrong |
| Needless searches | Searches when the packet already held the answer, to check the left-out-history notice doesn't make the model over-search |
| Harm rate | Questions that pass with no packet and fail with it. A wrong pull costs more than a missing one |
| Wasted lookups | Lookups the builder ran that nothing in the answer used |
| Tool calls and turns saved | Against the `bare` arm at the same accuracy |
| Tokens per turn | Cost, and fit inside ~3K tokens for small models |
| Cost per turn with caching | Real cost with prompt caching on, since cached history is cheap and a packet only wins past a certain length |
| Time to first token | For local models, where caching is about speed |
| Wrong-item acceptance | How often the model uses a packet item that's wrong |
| Right-item rejection | How often the model ignores or overrides a packet item that's right. Watched closely with the trust note on |
| Sorter split/merge | Over-splitting and over-merging reported separately (overlapping B-cubed precision and recall), scored at decision time |

## Test sets

1. **Pain-mined (primary).** Search a real chat export for moments like "look at our past chats", "you forgot", "reread" and "we already decided". Each hit is a real memory failure, and the thing that was forgotten is the right answer. Replay up to that moment through each arm and check whether it would have held.
   - Exports go in `evals/data/exports/` (git-ignored): Claude.ai's `conversations.json` and `claude_code_cloud/channels/messages.json` (Settings, Privacy, Export data), and ChatGPT's `conversations-NNN.json` (Settings, Data controls, Export). `src/exports.ts` reads all three into the same turns.
   - `loop/pain-mine.ts evals/data/exports/*.json` lists the follow-ups and failures to label.
   - `loop/pick-chats.ts evals/data/exports/*.json` picks the chats to replay against compaction: ones where you said the chat lost context, and ones that passed the context window (200K tokens by default, tool calls included). Each is written whole to `evals/data/picked/`, with the turn where the window first filled.
   - `eval estimate|run --set real-chats --chats <dir>` replays them through the arms (packet, compaction and full by default): see [Real chats](#real-chats).
2. **Interleaved export.** Take real past chats and interleave them into one fake endless stream, then score how well the sorter splits them back. Those chats were sorted by hand when they happened, so the labels come free. Make it harder: strip each chat's opening turn and the assistant's topic restatements, shuffle at turn level rather than by timestamp (chats rarely overlap in time), and splice sentences from two chats into single messages. Ground truth is imperfect, since several chats can be one project and one chat can drift.
3. **Canaries.** Known facts planted in real conversations on purpose. See [canaries/](canaries).
4. **Real labels.** After a week of real use, hand-label about 200 Beep turns at span level.
5. **Public benchmarks.** LongMemEval, BEAM and LoCoMo, run as packet plus one message. See [memory-benchmarks.md](../docs/research/memory-benchmarks.md).
6. **Trick set.** Cases built to fool the packet, since wrong context hurts more than none:
   - **Sloppy wording:** paraphrases, typos, slang and half-sentences for something that was said precisely.
   - **Lexical traps:** exact, precise wording that matches the wrong thing better than the right one.
   - **Stale facts:** something said, then changed or rejected later. Only the newest version is right.
   - **Look-alike names:** near-duplicates, misspellings and misheard names ("Mackie" written "Macie").
   - **No answer:** nothing relevant exists, so the right answer is "we never talked about that".
   - **Distractors:** segments planted to look relevant but answer a different question.

   Every case runs on both large and small readers, with the trust note on and off.

   Built so far: the **bad-query set** ([sets/bad-query/cases.json](sets/bad-query/cases.json)), 24 dev LongMemEval questions reworded three ways (paraphrased, a wrong or misspelled name, too vague) so that the packet's prefetched `search_history` call, which is the app's own query for the message, misses the evidence while the original question still finds it. It scores whether the reader judges the query, searches again and gets it right. See [Bad queries](#bad-queries).

## Reader ladder

The builder and the reader are measured separately. The earlier automated packets (1-3/12) used LFM3 1.7B as the reader, so they can't tell a bad packet from a weak reader.

Every builder runs with three readers, strongest first:

1. **Claude Opus:** tests the builder alone.
2. **Claude Haiku:** how a smaller frontier model fares on the same packets.
3. **LFM3 1.7B:** the small-model track.

Each reader reports accuracy against packet size, next to packet recall.

## Per-model sweeps

Each model profile gets its own settings, so each reader sweeps them:

- **Raw-turn window:** how many recent turns ride along raw.
- **Switch threshold:** how long the history gets before packets replace the plain chat, from turn one up.

The result for each model is where the packet starts beating the full chat on accuracy, cost and speed. That point becomes the profile's default. Expect it to be late for Claude and early for small local models.

## When evals run

Not every benchmark on every change. Three tiers, cheapest first:

| Tier | When | What | Cost |
| --- | --- | --- | --- |
| **Recall check** | Every packet-builder change | Is the evidence in the packet? No answering model, no judge. Our canaries plus LongMemEval's labeled evidence sessions and turns, and packet size | Free, deterministic, minutes |
| **Dev run** | Before merging a builder change | Answers and judging on a fixed dev slice: pain-mined set, canaries, resolver tests, and about 50 stratified LongMemEval_S questions | Small; one reader and one judge call per question |
| **Full run** | Milestones and any public claim | Full LongMemEval_S, BEAM, LoCoMo (audited key), each arm, several runs, with intervals that cover run-to-run noise; LongMemEval_M and BEAM-10M as stretch | The expensive one, so rare |

Rules that keep the numbers honest:

- **Tune on dev, report on held-out.** The full-run questions are never looked at while tuning, so the builder can't overfit to them.
- **No benchmark-specific prompts.** The same packet builder and reader prompt run everywhere.
- **Recall before accuracy.** If a change doesn't raise packet recall or cut packet size, it doesn't need a dev run.
- **Track accuracy against packet size,** since a lean packet trades recall for tokens (see [threader.md](../docs/research/threader.md)).

## Running it

```
evals/scripts/fetch-longmemeval.sh                        # LongMemEval_S, about 265 MB, checked by sha256
evals/scripts/fetch-embedders.sh                          # potion-base-8M and potion-retrieval-32M (model2vec, MIT), about 155 MB, checked by sha256; recall and empty-rate use them for the profiles' embedding veto, and skip it with a warning when absent
npm run cli -- eval recall                                # free: is the evidence in the packet? Every profile
npm run cli -- eval estimate --profile small-local        # free: what a real run would cost
npm run cli -- eval run --limit 12 --no-tools --arms packet,bare   # on a Claude plan, through subagents
npm run cli -- eval recall --set bad-query                # free: does every bad-query case still miss, and stay findable?
npm run cli -- eval estimate --set bad-query              # free: what a real bad-query run would cost
npm run cli -- eval estimate --set real-chats --chats evals/sets/real-chats/fixture   # free: the real-chat runner on the synthetic fixture
python3 evals/scripts/prep-beam.py 100K                   # BEAM-100K into evals/data/beam/; see BEAM on a Claude plan
npm test                                                  # unit tests for the core and the harness
```

Pull requests that touch packages/core, evals or apps/cli also get the recall check in CI ([recall.yml](../.github/workflows/recall.yml)): it runs `eval recall` on the PR and on its base and puts the difference on the run's summary page and in a comment on the PR, which each run edits in place (PRs from forks only get the summary page). It only reports, it never fails a PR.

Every setting comes from the model's profile in [packages/core/src/profiles.ts](../packages/core/src/profiles.ts): context window, switch threshold, packet ceiling, confidence cutoff, raw-turn window, segment cap, tools and search size. `--profile` picks one; `claude` is the default and `small-local` is sized for LFM3 1.7B in the browser. The reader is whatever `--reader` names (Claude Haiku 5.5 by default), so a small-local run measures that reader on small-model packets, not LFM3 itself, and its `full` arm still sends the whole history, more than a 6K window could hold.

The dev slice is the 50 question ids in [slices/longmemeval-s-dev50.json](slices/longmemeval-s-dev50.json), stratified by question type with a fixed seed. `--split held-out` runs the rest, for headline numbers only, minus any question that shares evidence with dev: an `_abs` twin of a dev question, or one whose evidence chat shares an evidence turn word for word, or at least half its turns, with a dev question's. That leaves 437, with 13 left out of both. `eval recall` refuses held-out, so tuning never looks at it. 100 of them ([slices/longmemeval-s-heldout100.json](slices/longmemeval-s-heldout100.json), stratified by type with seed 20261130, picked before any run) got one free recall check of the dev-tuned bars on 2026-11-30 (`loop/held-out-check.ts`, [results](results/longmemeval-s-heldout100-check.md)), so they're seen, and `--split held-out` leaves them out: it runs the other 337. Nothing else enforces this: run held-out only for headline numbers. The overlap runs both ways as filler: some dev evidence chats appear in held-out histories, and some held-out evidence chats appear in dev histories. Neither gives answers away, but held-out isn't fully independent of what tuning looked at. Grouping matches turns word for word, so a held-out question can still ask about the same event as a dev question through reworded evidence (one clear case among the 437, a few weaker ones). `--limit n` takes a stratified pick of either. `--repeats n` runs every question n times.

The loader sorts each question's chats by date before anything else sees them, since the benchmark's file order isn't time order for 211 of 500 questions and a real chat log always is; every arm gets the same order. Some benchmark chats are dated after the question's own date (76 questions); that's the benchmark's data and is the same for every arm.

### Ways to answer

- **On a Claude plan (`--backend subagent`, the default):** each reader and judge prompt is written to `pending/` in the run's folder (default `evals/results/smoke/<profile>/`). A subagent answers each one from that file alone into `answers/` under the same name, and the same command run again picks the answers up: first the readers, then the judge, then the summary. Use it for iteration. It needs `--no-tools`, since a file can't run a search, and refuses to start without it. Its `pending/` prompts hold the gold answers, so git ignores them. Token counts are estimates of the prompt alone, and cost and latency don't compare with API runs.
- **Through Claude Code on a Claude plan (`--backend claude-cli`):** each reader, summarizer and judge call is one `claude -p` run, with no tools of Claude Code's own and the request rendered the way the subagent backend renders it (system prompt, then the tools with the `<tool_call>` line protocol, then the messages on stdin). Token counts are what Claude Code reports, cache reads and writes included; cost columns price them at list prices, and Claude Code's own estimate is in the header. Nothing is billed per token. See [BEAM on a Claude plan](#beam-on-a-claude-plan).
- **On the API (`--backend api`):** needs `ANTHROPIC_API_KEY` and refuses to start if the estimate passes `--max-cost` (default $5). During the run it stops starting new answers once real spending reaches the same cap; answers already running finish, so it can go over by a few, and the summary says so if it stopped early. Use it for headline numbers.

### LFM3 1.7B as the reader (free, local)

`--backend local` runs the on-device model as the reader on your machine: LFM3 1.7B, the app's exact file, through core's `localProvider` as in the app (see the differences list above for what still can't match). The reader is free. The judge is still Claude Opus on the API (about $0.002 a question), capped by `--max-cost`; `--judge-backend none` keeps the answers in `answers.jsonl` without judging, for free. One answer at a time, as on the device. On small-local, `--profile` defaults to small-local with this backend.

Once, on a Mac (Node 22.6 or later):

```
npm ci
evals/scripts/fetch-longmemeval.sh
evals/scripts/fetch-embedders.sh
evals/scripts/fetch-lfm3.sh                 # the app's GGUF, 1.05 GB, checked by size and sha256
export ANTHROPIC_API_KEY=...                # for the judge only; or add --judge-backend none
```

**Ollama** (the Ollama app running):

```
evals/scripts/lfm3-ollama.sh                # imports the file as lfm3-beep: no library tag, no template, num_ctx 8192
npm run cli -- eval run --backend local --local-api ollama --profile small-local --arms packet,packet-block --split dev --limit 50 --max-cost 0.50
```

**LM Studio:** import the file, load it at 8,192 tokens under the name the eval asks for, and start the server (or do the same in the app: My Models, then load with Context Length 8192 and the API identifier `lfm3-beep`, then Developer, Start Server).

```
lms import evals/data/lfm3/LFM3-1.7B-QAD-Q4_0.gguf
lms ls                                      # the model's key
lms load <that key> --context-length 8192 --identifier lfm3-beep
lms server start
npm run cli -- eval run --backend local --local-api lmstudio --profile small-local --arms packet,packet-block --split dev --limit 50 --max-cost 0.50
```

**llama.cpp,** the closest match to the app and what GitHub Actions runs:

```
brew install llama.cpp
evals/scripts/lfm3-server.sh                # leave it running: Metal, 6,000-token window, one slot, port 8080
npm run cli -- eval run --backend local --local-api llamacpp --profile small-local --arms packet,packet-block --split dev --limit 50 --max-cost 0.50
```

`--local-url` points at another host or port, and `--local-model` at another name. Ollama and LM Studio load at 8,192, not 6,000, because neither has a tokenize endpoint: the eval counts a prompt by reading it, and a server loaded at 6,000 would cut a long prompt before it was counted. Core still holds every call to 6,000. All three need a build that runs LFM3 (llama.cpp b12902 does); if loading fails on an unknown architecture, update the app.

The summary adds each arm's reader time per answer and how many fresh contexts it started. On a 2-core Linux container (CPU only) an answer took about 27 seconds (prompts read at about 130 tokens a second, answers written at about 15), so 50 questions on two arms is about 45 minutes there; a Mac with Metal is faster.

**In GitHub Actions:** the **Evals (LFM3, local)** workflow ([evals-lfm3.yml](../.github/workflows/evals-lfm3.yml)) builds llama.cpp on the runner's CPU (cached after the first run), fetches the same file and runs the same command with `--local-api llamacpp`. Inputs: arms (default `packet,packet-block`), question count (default 50), split, judge, judge backend and max cost (default $0.50). It uploads the same summary and answers as the paid workflow.

### The paid run in GitHub Actions

The **Evals (paid)** workflow in [.github/workflows/evals.yml](../.github/workflows/evals.yml) runs only when someone presses **Run workflow** on the repo's Actions tab. It reads the `ANTHROPIC_API_KEY` repository secret. Inputs: profile, arms, question count, split, repeats, max cost (default $2), reader and judge. The run stops before any call if its estimate is over the cap, and stops starting new answers once it has really spent the cap. The summary table lands on the run's page and every answer and verdict is attached as an artifact. Nothing is committed back.

### What the harness does today

- **Arms:** all five (and the packet variants) answer each question with the web chat's system prompt (core's `systemPrompt`, describing the tools the request offers) and the same reader (Claude Haiku 5.5 by default). Runs before Dec 1, 2026 used a shorter eval-only prompt, the search tool alone and the date in the message, so their numbers aren't comparable with later ones. `full` gets every past chat, up to 160K estimated tokens (headroom under the 200K window for text that tokenizes denser than 3.5 characters a token): past that (only real chats get there; the largest LongMemEval_S history is about 149K) it keeps the newest turns that fit and says the oldest were left out. `compaction` folds chats into a running summary each time the transcript passes the profile's `compactAt`, written by the reader model, and gets no tools: the classic approach. The summary is asked to stay within about a third of `compactAt` (7,500 words on claude, well under the 16K output cap, since a cut-off summary fails both compaction arms) and to keep what the assistant recommended or answered as well as what the user said, and a last fold leaves only the summary when what's left is too big. A chat over 100K tokens on its own (a long real day) is folded in parts split between turns, so no summary call runs past the window. The length is asked for, not forced: a summary that runs long gives compaction more than `compactAt`, and the packet-or-context column shows what each arm really got. On small-local, a 2,500-token `compactAt` means about one summary call per chat, so its compaction and `full` numbers describe a reader with a bigger window than the target model's. `compaction-search` is the same summary plus the tools. `packet` gets exactly what the web chat sends, on every question. `bare` gets only the left-out-history notice. Every arm but `compaction` gets the web chat's tools with the same number of rounds, or none with `--no-tools`, and every arm without the whole history is told it was cut and, when it has the tool, that the tool reaches all of it. On the last round the tool stays defined but the reader can only answer (`tool_choice: none`; not yet checked against the live API). The packet arms run the same reader loop. When the prompt carries a prefetched call, the tool stays defined on every round, since the API needs it for a `tool_use` in the history, and the reader's own lookups run through the same per-question functions as that call (core's `runLookup`; arms without a packet get them from `turnLookups`, with no current chat); with `--no-tools` the model has no tool, so the lookups stay in the block. The subagent backend renders the call and result as plain lines. The ablations drop their part in the builder, so the few tokens it frees go back to the packet's budget.
- **What `packet` against `bare` measures:** the whole builder, its own retrieval included. The packet ranks with two fused BM25 indexes and a cutoff and fills up to its ceiling before the reader starts; the shared search tool runs the same fused search (`searchHistory` in core) and returns the profile's `searchResults` best units per round, marking the ones the packet would have left out as low confidence instead of dropping them. So a gap between them is the builder's cutoff, budget and up-front hand-over, not a different ranking. Runs before Nov 26, 2026 used plain BM25 for the tool, so their `bare` numbers aren't comparable.
- **Summary:** accuracy with a 95% bootstrap interval over questions (repeats averaged per question first), errors, reader input tokens (every reader call, tool results included: the headline token number), summarizer input tokens, the packet or summary size (over answers that didn't fail; estimated at about 3.5 characters a token, while reader and summarizer input are what the API billed), tool calls (the Searches column counts every tool the reader called), the arm's own cost per question (reader and summarizer), the judge's cost per question, the same job for every arm, and the run's total with the judge. Below it, each arm paired against `bare` and against `packet` on the same questions, with its own interval. A failed call, the reader's or the judge's, counts as wrong, keeps the answer and what it cost, including a cut-off call's billed output. The exception is an API outage that outlasts the client's 10 retries (a rate limit, overload, server error, timeout, refused key or lost connection), or a local server (`--backend local`) that stays down through its 10: it's left out of accuracy, the per-question token and cost averages and the paired tables, still counts in the run's total, and is counted in its own column, since outages hit the arms with the biggest prompts hardest. If any arm has outages, its accuracy covers fewer questions, so trust the paired tables. The reader gets at most one tool call per round. Cost uses list prices, Haiku's over-100K-token price included, with no caching. The two compaction arms share one summary per question, so they differ only in the tools and the system prompt's line about them; each reports the summary's cost as its own, and the run's total and its spending cap count it once. An empty answer counts as an error. With no tools, no prompt mentions a tool. A run refuses a reader or judge with no price, or an estimate with any errors.
- **Recall baseline:** next to each profile's packet, plain BM25 top-k over the same segments filled to the same ceiling, with bootstrap intervals and a paired difference. On claude the packet beats it by one question of 47, which isn't a shown gain; small-local's gap is larger. The recall numbers are tuning numbers: the segment cap and cutoff were picked on the same dev slice.
- **Judge:** LongMemEval's own per-type judge prompts, word for word, read by Claude Opus 5.5 instead of the paper's GPT-4o, with the summarizer's generous 16K output cap. The reader's cap is the profile's `answerTokens` (4,000 on claude, 600 on small-local), the same one the web chat uses, through core's `replyTokens`; an answer cut off there counts as an error. A verdict passes only if it starts with "yes". Scores compare across our arms, not with published numbers. The benchmark's rubric is lenient ("contains the correct answer"), and abstention questions, which a refusal passes, count in headline accuracy; per-type accuracy is in summary.json. The judge's temperature is left at the default (the paper used 0) and it gets a one-line system prompt the original doesn't have; a reply that starts with "no" is a fail, and one that starts with neither is a judge error, in the Errors column. The judge isn't checked against the paper's GPT-4o judge or human labels, and its lenient rubric credits an answer that names several candidates, which can help an arm that sees more of them.
- **Statistics:** 50 dev questions, one run by default, and each arm compared with both `bare` and `packet` with no correction for making several comparisons. Treat dev gaps under about 12 points as noise, and go by the printed paired intervals; headline claims need held-out and repeats.
- **Packet ceiling:** retrieved history always fits the ceiling, but standing rules from the chat are added without a cap, so a history full of them could push a packet over. No LongMemEval question does (the largest header is under 400 tokens).
- **Packet builder v1:** rule resolver, registers, BM25 over segments capped per profile (all words fused with the user's words only). Weak matches below the profile's cutoff stay out, so the ceiling isn't a target. An absolute bar (`minScore`) leaves the packet empty when even the best unit scores under that share of the most any unit could score on the query; it's all-or-nothing, so a packet that isn't empty carries as many weak units as before. No embeddings and no topic splitting yet.
- **No leaks:** LongMemEval's session ids name the evidence sessions, so the loader renames every session `chat-N` and packets show no ids at all.

Results: [recall](results/longmemeval-s-dev50-recall.md), the [held-out check](results/longmemeval-s-heldout100-check.md), the bad-query [check](results/bad-query-check-claude.md) and [estimate](results/bad-query-estimate-claude.md), real-chat estimates on the synthetic fixture [as is](results/real-chats-fixture-estimate-claude.md) and [padded to 250K tokens](results/real-chats-fixture-estimate-claude-250k.md), estimates for [claude](results/longmemeval-s-dev50-estimate-claude.md) and [small-local](results/longmemeval-s-dev50-estimate-small-local.md), and subagent smoke runs in [results/smoke/](results/smoke), which are a pipeline check from an older version, not results.

### Bad queries

`--set bad-query` runs the [bad-query cases](sets/bad-query/cases.json) through the `packet` arm (any arm with `--arms`), plus each original question once as a control. The packet arm is core's `messagePrompt`, so the bad query the reader sees is the one the app would run for that message, not one swapped in. The judge gets the original question and answer. Before any estimate or run, a free check confirms every case: the prefetched result, and everything else sent, holds no piece of the evidence, and the original question through the same search brings all of it back. A run refuses to start if any case fails. It needs the search tool, so it runs on `--backend api` only and refuses `--no-tools`. The summary adds, per kind: passed, searched again, found the evidence with a search of its own (the reader's queries rerun through the same per-question search, free), and passed among those that searched. Estimated at $0.14 to $0.17 for 32 questions (24 cases and 8 controls) with Haiku 5.5 reading and Opus 5.5 judging; not run.

### Real chats

The headline check: packet against compaction and the full chat on real long chats. The chats are private, in the `kealjones/beep-eval-chats` dataset on Hugging Face (a zip with `picked/*.json` from `pick-chats.ts` and `pain/candidates.jsonl` from `pain-mine.ts`). Unzip it under `evals/data/` (git-ignored) and never commit any of it:

```
unzip beep-eval-chats.zip -d evals/data/chats
npm run cli -- eval recall --set real-chats --chats evals/data/chats --draft       # stubs to hand-write: questions.draft.jsonl
npm run cli -- eval recall --set real-chats --chats evals/data/chats               # free: is labeled evidence in the packet?
npm run cli -- eval estimate --set real-chats --chats evals/data/chats             # free: prints the cost, writes nothing
npm run cli -- eval run --set real-chats --chats evals/data/chats --backend api --max-cost 20
```

- **Questions.** `questions.jsonl` in the folder, one per line: `{"chat": "<picked file name without .json>", "at": 812, "question": "...", "answer": "...", "evidence": [140]}`. `at` is the turn to ask in place of (left out: after the last turn); `evidence` (turn indexes) is optional and makes `recall` work. `--draft` writes stubs from the pain-mined failures and updates in the picked chats, with what was said and where; fill in question and answer, keep the good ones, save as `questions.jsonl`. With no `questions.jsonl` (or `--questions cloze`), questions are built automatically: from the older part of each chat (before the window filled), up to 5 user turns that each hold a number or name said nowhere else in the chat, asked for by the message's opening words after the last turn. Those quote the user's own words, so they suit search and flatter the packet; hand-written questions are the headline.
- **Replay.** The chat up to `at`, grouped into one session per day (UTC) with the question's day as the current session, so its latest turns ride along raw, as the web chat keeps an endless chat. Questions asked at the same point of a chat share one compaction summary.
- **Arms.** `packet`, `compaction` and `full` by default; any with `--arms`. Answers, prompts and summaries go to `evals/runs/` (git-ignored), and the estimate only prints; only the committed synthetic fixture's estimate is written to `evals/results/`.
- **Cost.** On the [synthetic fixture padded to 250K tokens](results/real-chats-fixture-estimate-claude-250k.md) (a picked chat passed 200K by definition): compaction about $0.18 per point in a chat that questions are asked at (one summary of the whole chat), the full chat $0.08 to $0.32 per question (160K tokens, Haiku's long-prompt price, more if it searches), the packet under $0.002, and the judge about $0.004 per answer. 20 chats with 5 questions each at the end would land between about $13 and $37, most of it the full arm; `--arms packet,compaction` takes it under $5.

### BEAM on a Claude plan

The BEAM head-to-head in [PREREGISTRATION.md](../PREREGISTRATION.md), run on a Claude Max plan through Claude Code's CLI instead of API credits. Beep's arms run through this harness with `--set beam --backend claude-cli`; Claude Code's own memory pieces run through [beam/session.ts](beam/session.ts). Both use `claude -p` on the plan's login, so each run uses up the plan's usage limits, not money. The cost columns are list prices for the tokens Claude Code reports, so cost per correct answer still compares.

**On your own machine, step by step:**

1. **Install and log in.** Install Claude Code ([setup](https://code.claude.com/docs/en/setup)), run `claude` once and log in with the Max plan (`/login`). `claude --version` goes in the preregistration at freeze. Every call here leaves `ANTHROPIC_API_KEY` out of the child's environment, so a key in your shell is never used. Then, in the repo, `npm ci`.
2. **Prep the data.** `python3 evals/scripts/prep-beam.py` downloads all three splits (100K, 500K, 1M; the 100K file is about 13 MB, the others much larger) into `evals/data/beam/` (git-ignored) and records the dataset revision in `meta.json`. `python3 evals/scripts/prep-beam.py 100K` does one split. Optional: `evals/scripts/fetch-embedders.sh`, so packets and the search tool use the profile's embedding gate as in the app.
3. **Dry run (free).** Prints every command it would run and a token estimate per conversation, and runs nothing:

   ```
   node --experimental-strip-types evals/beam/session.ts --split 100K --limit 1 --judge claude-sonnet-5-5 --dry-run
   npm run cli -- eval estimate --set beam --split 100K --limit 1 --arms packet,packet-notools --reader claude-opus-5-5 --judge claude-sonnet-5-5
   ```

   `--limit n` takes the first n conversations in the order seeded with 20261202 (both print it); `--conversations 10,9` names them instead.
4. **Pilot: one BEAM-100K conversation.** Note the plan's usage (`/usage` in Claude Code, or claude.ai's usage settings), run both, then look again:

   ```
   node --experimental-strip-types evals/beam/session.ts --split 100K --limit 1 --judge claude-sonnet-5-5 --out evals/runs/beam-pilot-cc
   npm run cli -- eval run --set beam --split 100K --limit 1 --backend claude-cli --reader claude-opus-5-5 --judge claude-sonnet-5-5 --arms packet,packet-notools --out evals/runs/beam-pilot-beep
   ```

   The difference is what one conversation costs of the weekly limit. Each run writes `answers.jsonl` and `summary.md` to its `--out`. If the plan's limit or login stops a session run, it says so and keeps everything; the same command picks up where it stopped. (The harness run has no resume: rerun it whole.)
5. **Second judge: GPT-6 Luna through Codex.** Grades the answers you already have again with a non-Claude model on a ChatGPT plan, with no reader calls. Install the Codex CLI (`npm i -g @openai/codex` or `brew install codex`), then:

   ```
   codex login            # sign in with ChatGPT; no API key needed
   codex login status     # exits 0 and says how you're logged in
   npm run cli -- eval rejudge --judge-backend codex evals/runs/beam-pilot-beep/answers.jsonl evals/runs/beam-pilot-cc/answers.jsonl --out evals/runs/beam-pilot-codex
   ```

   Both runners write `answers.jsonl` at the top of their `--out`, so a run folder works in place of the file too. It writes `judged-codex.jsonl` (every call: labels, per-item scores and reasons, token usage) and `summary-codex.md`: per arm, the codex score overall and by type, the Claude judge's score on the same answers, and how often the two agree per rubric item (exact agreement, and Cohen's kappa over 0, 0.5 and 1). If a usage limit stops it, the same command picks up where it stopped. To judge a new run with codex from the start instead of Claude: `--judge-backend codex` on `eval run --set beam`, or `--judge codex` on `evals/beam/session.ts`; either answers everything first, then judges. `--judge-model <id>` picks another model, and `--judge-each` judges each answer in its own call.
6. **The full run.** The same two commands with `--split 500K --limit <n>` (the preregistered cell), then `100K` and `1M` for the growth check. Add `--concurrency 2` to the harness run to answer two at a time.

**The Claude Code arms** (`--arms`, default all three):

| Arm | What it is |
| --- | --- |
| `cc-autocompact` | Claude Code's default auto-compaction with auto-memory turned off (`CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`), no tools. On Opus 5.5 the default window compacts near 400K tokens (model-config docs, "Default auto-compact thresholds"), so a BEAM-100K conversation never compacts. Claude Code 2.1.346 compacted later: at 809K and 812K tokens on a LongMemEval_M history (Dec 12, 2026, [results](results/longmemeval-m-cc-automemory/summary.md)), so check the threshold on the version you run. `--autocompact <auto or tokens>` passes Claude Code's own `--autocompact` flag to try another window |
| `cc-automemory` | Auto memory on: `CLAUDE_CODE_DISABLE_AUTO_MEMORY=0` forces it on ([env-vars](https://code.claude.com/docs/en/env-vars)), `autoMemoryDirectory` points it at a folder of the run's own ([settings reference](https://code.claude.com/docs/en/settings-reference#automemorydirectory)), and it gets Read, Write and Edit with edits accepted only inside that folder (`--permission-mode acceptEdits --add-dir`). Each question gets its own copy of the folder, so one question's notes can't reach the next |
| `cc-search` | Its own ingested session with Beep's `search_history` there from the first chat, as for someone who has it installed: a stdio MCP server ([beam/search-mcp.ts](beam/search-mcp.ts)) running core's lookup over that conversation with the claude profile, passed with `--mcp-config` and allowed with `--allowedTools mcp__beep__search_history` |

How each conversation runs:

- **Ingest.** One session per conversation per arm (`cc-search` once shared `cc-autocompact`'s and added the tool at question time, but a changed tool list misses the prompt cache, so every question rewrote the whole session: $47.68 of the 100K pilot's ~$60), started with `--session-id <uuid>` and continued with `--resume <uuid>`, one message per BEAM session: the day's turns as a transcript with its date, asking for a one-sentence acknowledgement. Every call gets the same fixed system prompt (`--system-prompt-file`, the file form of `--system-prompt`, since argv has a size limit), except `cc-automemory`, which keeps Claude Code's own prompt (where auto memory's instructions are) with ours added at the end (`--append-system-prompt-file`) and never uses `--prefill-under`, since a chat written in by hand gives it no turn to save notes from; runs in an empty temp folder outside the repo with `--strict-mcp-config`, and loads no CLAUDE.md (`CLAUDE_CODE_DISABLE_CLAUDE_MDS=1`, or `claudeMdExcludes` for `cc-automemory`, since the variable also turns auto memory off). Each step's usage, list cost, Claude Code's estimate and compactions go to `<out>/<conversation>/<group>/ingest.jsonl`.
- **Compactions** are counted two ways: `compact_boundary` events in the step's `--output-format stream-json --verbose` output (the SDK's `SDKCompactBoundaryMessage`), and `compact_boundary` records (or compact summaries) in the session's JSONL file.
- **Questions.** `--resume <uuid> --fork-session --output-format json` per question, so no question sees another. Each asks "Today is <the last session's day>." and the question, the day Beep's reader gets in its system prompt. Answers are capped at the claude profile's 4,000 output tokens (`CLAUDE_CODE_MAX_OUTPUT_TOKENS`, questions only, so compaction summaries aren't cut).
- **Costs.** Claude Code carries a session's totals across `--resume` and `--fork-session` (agent-sdk/cost-tracking, "Accumulate costs across multiple calls", since 2.1.277), so each step's share is its result less the totals before it. Token counts come from `modelUsage`, which includes compaction calls.
- **Judge.** BEAM's own judge prompt, word for word, one call per rubric item through `claude -p` (`--judge none` skips it; `--judge codex` uses the Codex judge below instead).
- **`--prefill-under <tokens>` (experimental).** Writes the first BEAM sessions straight into the session file (`~/.claude/projects/<cwd with non-alphanumerics as ->/<uuid>.jsonl`, or under `CLAUDE_CONFIG_DIR`) as user and assistant records, with a fixed "Got it." for each acknowledgement, up to that many estimated tokens, then feeds the rest live. It saves one model call per prefilled session. Keep it under the compaction threshold (about 367K on auto). Run `--check-prefill` first: one call that resumes a hand-written two-chat session and asks for a fact planted in it, and says whether this Claude Code version read it.

**Checked here, and not.** Tested with a fake `claude` on PATH ([test/fixtures/fake-claude](test/fixtures/fake-claude)): the commands, forks, cost accounting, compaction counting, resume after a stop, the MCP server, BEAM's judge and the loader. One real `claude -p` call was made while building this, on a machine that wasn't logged in, so only the error shape is real. Not yet checked against a real Claude Code: whether a hand-written session file is read (`--check-prefill` answers that), that compaction shows up as `compact_boundary` in the session file, and whether auto memory writes anything under a replaced system prompt (`ingested.json` records `memoryFiles`; zero means `cc-automemory` had nothing of its own to read).

**Scoring.** BEAM's judge prompt (`unified_llm_judge_base_prompt` from [their repo](https://github.com/mohammadtavakoli78/BEAM), commit b2da22e, `src/prompts.py`), one call per rubric item, each 1, 0.5 or 0, averaged per question: their `llm_judge_score`. Accuracy columns average that score, and `pass` means every rubric item scored 1. Differences from theirs: their judge is GPT-4.1-mini at temperature 0 and gets no system prompt; here it's a Claude model with a one-line system prompt. Their report scores event ordering by Kendall tau-b after an LLM matches the items; here event ordering is scored by its rubric like the rest. The prompt mentions a QUESTION it never fills in, in theirs and here.

**The Codex judge** ([src/codex-judge.ts](src/codex-judge.ts)) is a second, non-Claude judge, so Claude isn't the only one grading Claude. It differs from BEAM's judge in three ways, all to keep it cheap on a ChatGPT plan:

- **Batched.** One call per question, with every rubric item and every arm's answer to that question in it, where BEAM makes one call per rubric item. Answers are labeled A, B, C... in an order shuffled per question (seeded by the question's id), so the judge can't tell which arm wrote what, and position bias averages out across questions. The prompt keeps BEAM's rubric guidance word for word, with the output asked for as a list of `{response, criterion, score, reason}` held to a JSON Schema (`--output-schema`), reasons one short sentence. `--judge-each` puts each answer in its own call.
- **GPT-6 Luna through Codex, not BEAM's GPT-4.1 mini.** 4.1 mini is already gone from ChatGPT, OpenAI shuts it down in the API on January 14, 2027, and it isn't offered through Codex. Luna is OpenAI's named replacement for it (`gpt-6-luna` in Codex's model list). `--judge-model` takes any model your plan's `/model` list shows.
- **High reasoning effort** (`-c model_reasoning_effort="high"`). It was low to save the ChatGPT plan's limits; batching already keeps the call count down (one per question), so the judge gets the extra thinking.

Each call is `codex exec --json --ephemeral --skip-git-repo-check --ignore-user-config --ignore-rules --sandbox read-only` with the prompt on stdin, in an empty temp folder outside any repo (so no AGENTS.md), with web search, the shell tool, image viewing and bundled skills off, and a three-line instructions file in place of Codex's own (`model_instructions_file`, "Replacement for built-in instructions" in the config reference). `OPENAI_API_KEY` and `CODEX_API_KEY` are kept out of its environment, so it runs on the ChatGPT login. Codex's own docs show about 24.7K input tokens for a trivial prompt, nearly all of it cached: that overhead is paid once per question here instead of once per rubric item per arm. Every call's usage from `turn.completed` (input, cached, output, reasoning) is in `judged-codex.jsonl` and summed in `summary-codex.md`.

Checked against a fake `codex` ([test/fixtures/fake-codex](test/fixtures/fake-codex)) only: the calls, the label shuffle, the schema'd reply, usage sums, the errors, both answers formats and the agreement math. Only a real run shows the real token overhead, whether the instructions file really replaces Codex's own (the input count per call tells: well under 24K means it did), and which model Codex reports (its documented events name none, so the summary shows the model asked for).

## Data stays out of git

Real exports, replays, canary answer keys, downloaded benchmarks and run outputs go in `evals/data/` and `evals/runs/`, which are git-ignored. Summaries of public-benchmark runs go in `evals/results/`. This repo is public, and canaries only work if no model has seen them.

## Still open

- **Scoring spec:** what counts as a pass for each canary and test. Written by a person, not by the model that builds the packet, so the builder doesn't grade its own work.
- **Eval data:** the real chat export hasn't been requested yet.
