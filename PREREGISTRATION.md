# Preregistration: Beep against Claude Opus 5.5's own memory pieces

Written before any headline run. The commit that adds this file is the timestamp. Any change after that goes in [Deviations](#deviations), dated, with the reason.

- **Beep under test:** `main` at the merge commit of PR #64, the PR that lands this frozen file. Every run starts from that commit. Nothing in `packages/core` changes after that until every run below is done.
- **Model:** Claude Opus 5.5 (`claude-opus-5-5`) for every arm, same effort setting, fast mode off, answers capped at the same output tokens.
- **How it runs:** every arm runs through Claude Code's CLI (`claude -p`) on a Claude plan, not on API credits. Beep's arms go through the eval harness with `--backend claude-cli`; the Claude Code arms through `evals/beam/session.ts`. See [evals/README.md](evals/README.md#beam-on-a-claude-plan).
- **Recorded at freeze:** the Claude Code version (`claude --version`): printed in each run's header and kept with its results, since it's whatever the machine running it has. Model IDs: every reader `claude-opus-5-5`; Beep's look-back `claude-haiku-5-5`; judges `gpt-6-luna` (main) and `claude-sonnet-5-5` (second). BEAM dataset revision: `Mohammadta/BEAM` at `3205395e897e7318c7b094ef4e6047b9b82dbb03`.

## Hypotheses

- **H1 (accuracy, non-inferiority).** On BEAM-500K, Beep as shipped (arm D) is no more than **M points** less accurate than the strongest Claude Code arm, compaction plus search (`cc-search`). M is set below once the question count is chosen.
- **H2 (cost).** Beep's cost per correct answer is lower than every Claude Code arm (`cc-autocompact`, `cc-automemory`, `cc-search`) and than full context (A). This holds both with every input token priced as a cache miss and with every input token priced as a cache hit.
- **H3 (growth).** As the history grows from BEAM-100K to 500K to 1M, Beep's input tokens per question stay roughly flat (slope under 10% of full context's slope), while full context grows with the history.
- **Exploratory, not tested:** how much the search tool adds (D against D0); what the registers add (D against C1 and C2); where each arm's evidence came from (a summary, the raw turns, a search or the packet).

## Design

| Arm | Gets each question | Notes |
| --- | --- | --- |
| 0. Closed book | The question only | Measures answers the model knew without the history |
| A. Full context | The whole history | The harness's `full` arm. Cached and uncached both reported |
| B. Classic compaction | A running summary of the history, rewritten whenever it passes 30K tokens (the claude profile's `compactAt`) | The harness's `compaction` arm, no tools. The only arm that compacts on BEAM-100K |
| `cc-autocompact` | Claude Code's session with the history, compacted by Claude Code's default auto-compaction | No tools. Default window, so on Opus 5.5 it compacts near 400K tokens: a BEAM-100K conversation never compacts |
| `cc-automemory` | The same, with Claude Code's auto memory on during ingestion and questions | Gets Read, Write and Edit, the tools auto memory writes with, confined to a memory folder of its own |
| `cc-search` | `cc-autocompact`'s session plus Beep's `search_history` tool over an MCP server | The strongest baseline so far |
| C1. Hybrid RAG at the packet's size | BM25 plus embeddings, no registers, same search tool | Ablation of the builder |
| C2. Hybrid RAG filled to 8K | The same, filled to Beep's budget | Ablation; beat the packet on held-out recall |
| D. Beep as shipped | The claude profile on the frozen commit | The arm under test |
| D0. Beep, packet only | The same packet, no tools | Ablation |

The API's compaction endpoint (`compact-2026-01-12`) isn't tested. It may be run as a cross-check on one conversation, reported apart.

**Grid:** history size (BEAM-100K, 500K, 1M) × memory strategy (the arms above). 500K is the primary cell; 100K and 1M are for H3.

**Ingestion:** the same for every Claude Code arm. One Claude Code session per conversation, one message per BEAM session in order (that session's turns as a transcript with its date), with a short acknowledgement as the reply, under one fixed system prompt. Compaction fires wherever Claude Code's threshold falls, and the log records where each one lands. `cc-search` asks on `cc-autocompact`'s session, since the only difference is a tool added at question time. Beep's ingestion is indexing only, with no model calls: its time and memory are reported, and it has no token cost.

**Questions:** each one runs on its own fork of the same post-history state (`--resume --fork-session`), so earlier answers can't leak into later ones. Asking all of a conversation's questions in one live thread is reported as a second mode, not the primary result.

## Data

- **BEAM** ([arXiv 2510.27246](https://arxiv.org/abs/2510.27246), [dataset](https://huggingface.co/datasets/Mohammadta/BEAM), CC BY-SA 4.0), splits 100K, 500K and 1M (20, 35 and 35 conversations). Conversations are drawn by seed `20261202` from each tier, and their IDs are listed here before any run. Seeded order: 100K `10,9,3,12,20,5,16,4,19,7,13,11,8,14,2,1,15,6,17,18`; 500K and 1M (both IDs 1 to 35) `7,3,14,1,15,22,24,8,28,35,21,5,9,10,33,13,23,27,19,20,17,34,12,6,26,18,25,16,32,4,2,29,11,30,31`. Drawn: 500K `7,3,14,1,15`; 1M `7,3,14,1,15`; 100K `12,20,5,16,4`, the first five not used in development (see [Tuning and disclosure](#tuning-and-disclosure)). Every conversation that is drawn is reported.
- Each conversation is measured with the API's token counter first. A 1M conversation over 950K is replaced by the next ID in the seeded order, and the replacement is noted here.
- **Not used for any claim:** LongMemEval_S held-out, because it was used to decide on PR #53 (embedding recall); LoCoMo, whose earlier runs count as pilots. Both are reported as pilot results with that label.

## Measures

- **Primary:** accuracy under BEAM's own rubric (nugget scores 1, 0.5, 0), averaged per question.
- **Secondary:**
  - Cost per correct answer, three ways: all cache hit, all cache miss, and at list prices for the tokens as Claude Code reported them (cache reads and writes as reported). Nothing is billed per token: the runs use a Claude plan, so cost is computed from the reported tokens, and Claude Code's own estimate (`total_cost_usd`) is reported beside it. Compaction calls are counted, since Claude Code's per-model usage includes them.
  - Input, output, cache-read and cache-write tokens.
  - Tool calls, model calls, compactions, and compactions that returned no summary.
  - Latency at p50 and p95.
  - Accuracy per BEAM ability, including abstention.

## Judging

GPT-6 Luna (`gpt-6-luna`) is the main judge, through Codex (`codex exec` on a ChatGPT plan), at high reasoning effort. It isn't BEAM's GPT-4.1 mini: 4.1 mini is already gone from ChatGPT, OpenAI shuts it down in the API on January 14, 2027, and Codex doesn't offer it. It isn't a Claude model either, so Claude doesn't grade Claude. It differs from BEAM's judging in one way, to keep it within a ChatGPT plan's limits: it batches, with one call per question holding every rubric item and every arm's answer to that question, where BEAM makes one call per rubric item. Answers in a batch are labeled A, B, C... in an order shuffled per question, so it is blind to arm. The rubric guidance is BEAM's, word for word. Details in [evals/README.md](evals/README.md#beam-on-a-claude-plan).

Claude Sonnet 5.5 is the second judge, through `claude -p`, on BEAM's own judge prompt one rubric item at a time, blind to arm. Both judges' scores are reported side by side with their per-item agreement (exact, and Cohen's kappa). 50 answers drawn by seed get hand-labeled, and each judge's agreement with them is reported as Cohen's kappa.

## Analysis

- Differences between arms come from a paired bootstrap over questions: 10,000 resamples and a 95% interval. McNemar's test is reported on answers scored fully correct.
- **H1 holds** if the lower end of the interval for D minus `cc-search` is above −M.
- **H2 holds** if D's cost per correct answer is below every Claude Code arm's and full context's under both pricings, with the bootstrap interval on the ratio excluding 1.
- **H3 holds** if Beep's fitted slope of input tokens against history size is under 10% of full context's.
- No run is stopped early because of how it's going, and no run is dropped. Every run that started is in the report.

## Sample size and budget

At about 90% accuracy, 100 paired questions give an interval on the difference of roughly ±7 to 8 points, 300 give about ±4, and 700 give about ±3. M and the question count are set together:

- Option A: 5 BEAM-500K conversations (about 100 questions), M = 10. Roughly $100 at list prices with caching.
- Option B: 15 conversations (about 300 questions), M = 5. Roughly $300.

**Chosen: Option A**, 5 BEAM-500K conversations, M = 10. These are list prices for comparison, not spending: the runs use the plan's usage limits instead. A dry run prints the exact plan and its token estimate first, and one BEAM-100K pilot conversation shows how much of the weekly limit a conversation takes before the rest start. Variance between runs is measured on BEAM-100K: two conversations, run three times. The headline cells run once, and that is stated in the report.

## Tuning and disclosure

Beep's settings were tuned on LongMemEval dev over many iterations. The baselines run at the defaults Claude Code documents, plus what's needed for them to run at all in a script (a fixed system prompt, no tools but the ones each arm is about, and no CLAUDE.md). That gap in tuning effort is a known limitation and is stated as one.

BEAM-100K was used in development before the freeze (Dec 3 to 4, 2026): conversation 10 to tune the look-back, its timeline and the notes header, and conversations 9 and 3 to check those changes held up. Those three are left out of the drawn 100K conversations, and any result on them is reported apart, labeled as development. Nothing was run on BEAM-500K or BEAM-1M before the freeze.

## Data release

Benchmark runs are published with code, configs, per-question logs and token usage, with one command to rerun them and the cost of a full rerun. Private chats from the real-chat replays are never published.

## Deviations

- **2026-12-04, before any run: the drawn 1M conversations are kept whatever their size.** The rule above replaced a 1M conversation over 950K tokens. It was there for one arm, full context (A), which puts the whole history in one request. The Claude Code arms compact on their own (near 400K) and Beep sends only its packet, so none of them needs it. And the dry run showed most of the drawn five are over 950K (core's rough estimates: 7 ~835K, 3 ~1,036K, 15 ~1,157K, 1 ~1,217K, 14 ~1,659K), so replacing them would have kept only the split's smallest histories, the opposite of what H3 is about. Instead, arm A gets what the harness already gives an Opus reader: the newest ~800K tokens of history, with the oldest turns dropped and its prompt saying so, as a chat app with no compaction would cut them. Arm A on 1M is reported as truncated to fit, with how much of each history it saw.
- **2026-12-04, after the 100K pilot (conversation 12, not a drawn one) and before any drawn run: `cc-search` ingests its own session.** Ingestion said `cc-search` asks on `cc-autocompact`'s session with the tool added at question time. In the pilot that made every question miss the prompt cache, since the tool list sits at the head of the prompt, and rewrite the whole ~295K-token session: $47.68 of the run's ~$60, while it searched 0 times. Now `cc-search` gets its own session, ingested the same way but with the search tool there from the first chat, as for someone who has it installed, and its questions resume that one. Its ingest cost is its own (PR #68).
- **2026-12-04, found in the same pilot: arm 0 isn't closed book.** The table calls it "the question only", but the harness's `bare` arm gets a notice that earlier chats exist plus the `search_history` tool, and in the pilot it searched about 5 times a question. So it's reported as what it is, search with no packet: it measures what the packet adds over searching alone. A true closed-book number isn't run.
- **2026-12-04, found in the same pilot: arm A goes in as a session turn on `claude -p`.** Arm A sent the whole transcript and the question as one fresh message per question, so every question missed the prompt cache and rewrote the history (the pilot: ~294K tokens of cache writes a question, $2.37 instead of about $0.15), which on 500K would have been most of the run's plan usage. Now the transcript goes in once per conversation as a saved Claude Code session turn, followed by one line saying the question comes next, and each question resumes it on a fork, as the Claude Code arms do, with compaction pushed past the transcript (`--autocompact 1000k`) so it's never summarized. The model reads the same transcript, still in the conversation and not the system prompt, plus that one line and its one-sentence reply (PR #71).
- **2026-12-04, after BEAM-500K conversation 7's first run: arm A's transcript goes in over several turns.** As one turn, Claude Code counted conversation 7's ~529K-token transcript as ~1M and refused every question ("a single-exchange conversation cannot be compacted"), so arm A has no answers from that run. Now the transcript goes into the same saved session over turns of about a chat each (~350K characters), each but the last followed by one line saying more chats come next, the way the Claude Code arms take it in. Arm A is rerun on conversation 7.
- **2026-12-06, written up after the 500K runs: full context (A) ran on conversation 7 only.** In Opus's tokenizer the drawn conversations run 0.67 to 1.01 million tokens, past its 1M window even before the question, so A can only run in its truncated form. It ran on conversation 7, cut to the newest history that fits (66.8% Luna, against the packet's 89.7% there), and the full-context half of H2 isn't evaluated.
- **2026-12-06, written up after the 500K runs: classic compaction (C) ran on conversations 7 and 3 only,** to save plan usage (46.7% against the packet's 85.7% on the same 39 questions). Claude Code's own auto-compact arm covers compaction on all five.
- **2026-12-06, written up after the 500K runs: Beep's ingest makes model calls.** The design above says ingestion has none. Since Dec 3 the app's look-back pass has Claude Haiku 5.5 read each chat stretch once it goes quiet and save notes and rules, and the evals run what the app runs, so it ran here too. Its tokens are counted in Beep's cost per correct answer.
