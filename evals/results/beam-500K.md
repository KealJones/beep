# BEAM-500K head-to-head: Beep vs Claude Code

Measured on Beep v0.1.0 (December 5, 2026, commit `b8a7981`). Beep has changed since ([CHANGELOG](../../CHANGELOG.md)) (from Dec 7, saved notes reach the packet by meaning even when the chat search finds nothing), and these numbers don't cover those changes.

Preregistered in [PREREGISTRATION.md](../../PREREGISTRATION.md). Five held-out BEAM-500K conversations (7, 3, 14, 1, 15; 0.67 to 1.01M Claude tokens each, by what Claude Code read in; every Claude Code session compacted while reading them in, 21 times across 15 sessions), 20 questions each. Every arm answers with Claude Opus 5.5 through `claude -p` on a Max plan. GPT-6 Luna, the preregistered main judge, scored every answer blind; Claude Sonnet 5.5 is the second judge.

## Pooled, 100 questions

| Arm | Luna | Sonnet |
| --- | --- | --- |
| Beep packet (arm D, as shipped) | **82.3%** | 73.5% |
| Beep packet, tools off | 82.3% | 73.7% |
| Claude Code auto-memory | 81.9% | 74.1% |
| Claude Code + search (`cc-search`) | 81.0% | 71.8% |
| Claude Code auto-compact | 72.3% | 63.1% |
| Search only, no packet | 62.2% | 51.8% |

Paired bootstrap, Luna scores (10,000 resamples, 95% interval; `evals/scripts/beam-pool.py`):

| Beep packet vs | Difference | Interval | Better / worse on |
| --- | --- | --- | --- |
| `cc-search` (H1, M = 10) | +1.6 | −4.1 to +7.2 | 20 / 17 questions |
| auto-memory | +0.6 | −5.3 to +6.4 | 22 / 19 |
| auto-compact | +10.3 | +2.8 to +18.2 | 30 / 17 |
| search only | +20.5 | +13.2 to +28.1 | 40 / 8 |
| packet, tools off | +0.3 | −2.0 to +2.4 | 9 / 9 |

McNemar's exact test on fully correct answers (preregistered): vs `cc-search` 11/5, p = 0.21; vs auto-memory 12/9, p = 0.66; vs auto-compact 20/4, p = 0.0015.

**H1 holds** under both judges (Sonnet: +2.0, −4.1 to +8.5). One Beep answer (conversation 3, abstention 1) was blocked by a safety filter as a false positive and is left out, so Beep's pairs are 99.

## Cost per correct answer

From the run's token counts at list prices, Luna-scored:

| Pricing | Beep packet | `cc-search` | auto-memory | auto-compact |
| --- | --- | --- | --- | --- |
| As run | $0.16 | $0.63 | $0.65 | $1.15 |
| Every input token a cache miss | $0.13 | $3.26 | $3.23 | $2.52 |
| Every input token a cache hit | $0.05 | $0.21 | $0.22 | $0.19 |

**H2 holds against every Claude Code arm** under both pricings, with every ratio's interval excluding 1. Beep's look-back pass (Haiku), like Claude Code's ingest, is spread over each conversation's 20 questions. Full context ran only on conversation 7, cut to the newest history that fits: 66.8% (Luna) against the packet's 89.7% there.

## Tool calls and time

| Arm | Tool calls / question | Median answer time |
| --- | --- | --- |
| Beep packet | 0.27 | 10.8s + 0.22s to build the packet |
| Beep packet, tools off | 0 | 7.9s + 0.22s |
| Claude Code auto-memory | 0.30 (conversations 14, 1, 15) | 12.1s |
| Claude Code auto-compact | 0 | 12.1s |
| Claude Code + search | 0.77 (conversations 14, 1, 15) | 13.6s |
| Search only | 1.28 | |

Packet build time is from `evals/scripts/packet-time.ts` on an M2 Max (median 223 ms over the 100 questions, no model calls). Claude Code's search and memory counts leave out conversations 7 and 3, where the counts read 0 because of a bug fixed in #73.

## By question type (Luna)

| Type | Beep packet | `cc-search` | auto-memory |
| --- | --- | --- | --- |
| temporal reasoning | 100.0% | 77.5% | 87.5% |
| knowledge update | 95.0% | 95.0% | 90.0% |
| preference following | 92.5% | 91.7% | 93.3% |
| instruction following | 90.0% | 100.0% | 100.0% |
| multi-session reasoning | 85.0% | 87.5% | 77.5% |
| information extraction | 83.3% | 79.0% | 74.0% |
| contradiction resolution | 77.5% | 68.8% | 67.5% |
| abstention | 72.2% | 61.1% | 88.9% |
| summarization | 66.8% | 72.0% | 69.1% |
| event ordering | 60.0% | 73.2% | 70.3% |

Event ordering is where the packet loses most.

## Still to do

H3 (100K vs 500K growth), the 50 hand-labeled answers and the 100K variance runs. The deviations (full context only on conversation 7, classic compaction only on 7 and 3, look-back's model calls) are dated in [PREREGISTRATION.md](../../PREREGISTRATION.md#deviations).

The full Luna rejudge, with per-arm judge agreement, is in [beam-500K-luna.md](beam-500K-luna.md). Every answer and verdict is in [beam-500K-raw/](beam-500K-raw/); `python3 evals/scripts/beam-pool.py evals/results/beam-500K-raw/judged-luna.jsonl` rebuilds the table above without calling a model.
