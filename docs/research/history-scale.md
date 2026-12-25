# How the packet holds up as the history grows

December 12, 2026. An endless chat only gets longer, so this measures two things as the history grows: how long it takes to build a packet, and how good the packet still is. Short version: build time grows in a straight line with the history (about a second per million tokens, on every message), and quality drops too. Neither fixes itself, so both need work before a chat gets to a few million tokens.

## Why a bigger history can't be avoided

The alternatives stop working sooner than the packet does:

- **The whole history in context** is the strongest setup while it fits. On LongMemEval_S, where each history is about 115K tokens, Opus 5.5 with everything pasted in answered 48 of 50 dev questions. With Beep's shipped packet it answered 43 of 50 (claude-cli backend, Opus 5.5 judging), and still 43 once its searches worked (the first run's were turned away by the harness, #105, #113). With a note telling it to search on counting questions (#114) it answered 47 of 50. That's the ceiling the packet is chasing. It also stops being possible once the history is bigger than the model's window, and LongMemEval_M's histories (about 1.4M tokens each) already are.
- **Claude Code's own memory** keeps going by compacting. On one LongMemEval_M question (479 chats fed one at a time, auto-memory on, Claude Code 2.1.346), it compacted at 809K and again at 812K tokens, saved no memory files at all, and still answered right ("4 siblings"). That read-in cost $52.36 at list prices for one question. Compaction works on a single question; whether its summaries keep the right details across months of chat is a different question, and it costs a full pass over everything said.
- **So the packet has to scale.** Per message it searches the whole history and sends only a few thousand tokens.

## Build time

`evals/loop/scale-bench.ts` stacks LongMemEval_M histories (about 1.4M tokens each, from the dev cut) into one, sorted by date, and times `buildPacket` on the claude profile with the real embedder (potion-base-8M). "First message" is a cold start: every user turn gets embedded. "Later messages" is the slowest of three messages after it, once the embeddings are cached. The machine was 2 cores of an Intel Xeon at 2.10GHz, on Node 22. Memory includes about 250 MB for the benchmark's own copy of the dataset.

```mermaid
xychart-beta
  title "Seconds to build one packet"
  x-axis "History size (million tokens)" [1.4, 2.7, 5.5, 11.0]
  y-axis "Seconds" 0 --> 16
  line [2.8, 3.7, 7.7, 15.7]
  line [1.24, 2.76, 5.38, 11.04]
```

Top line: first message. Bottom line: every message after it.

| Histories stacked | Sessions | Turns | Tokens | First message | Later messages | Memory (RSS) |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | 472 | 4,783 | 1.4M | 2.8s | 1.24s | 1,048 MB |
| 2 | 938 | 9,380 | 2.7M | 3.7s | 2.76s | 953 MB |
| 4 | 1,886 | 19,181 | 5.5M | 7.7s | 5.38s | 1,444 MB |
| 8 | 3,781 | 38,944 | 11.0M | 15.7s | 11.04s | 2,146 MB |

Every message costs about one second per million tokens of history, before the model sees anything. A phone will be slower than this container; that's not measured yet.

### Where the time goes

A CPU profile of the 2.7M-token run:

```mermaid
xychart-beta
  title "Share of CPU time, 2.7M-token history"
  x-axis ["Words + stems", "Garbage collection", "BM25 index build", "Word-split regex", "Embedding", "Everything else"]
  y-axis "%" 0 --> 50
  bar [19, 13, 10, 5, 10, 43]
```

About half of it rebuilds the keyword index from nothing on every message: each turn is split into words and stemmed (`contentWords`), the words go into two fresh BM25 indexes (`searchUnits`), and the garbage collector cleans up after. None of that text changed since the last message. Embeddings are already cached per text (`fileEmbedder`), so after the first message the meaning side is only cosines and barely shows.

A vector database (Minish's Vicinity, say) wouldn't help here: brute-force cosine over tens of thousands of turns is cheap next to the index rebuild. It's worth another look somewhere past tens of millions of tokens.

### When it gets slow

How long until a chat gets there depends on how much gets said. These rates are guesses, user messages and replies together:

| Rate | 1M tokens | 5M tokens | 10M tokens |
| --- | --- | --- | --- |
| Light, 10K tokens a day | about 3 months | about 1.4 years | about 2.7 years |
| Heavy, 30K a day | about 1 month | about 5.5 months | about 11 months |
| Coding all day, 100K a day | about 10 days | about 7 weeks | about 3 months |

At 1M tokens a message waits about a second, at 5M about five, at 10M about ten. A coding-heavy chat hits that within months.

## Quality

The same packet over a bigger history finds less, and lets in more junk. LongMemEval_S against LongMemEval_M (same 500 questions, about 10 times the history), claude profile, from the vocabulary-gap write-up (`docs/research/vocab-gap-2026-12-11.md` in PR #97):

| | LongMemEval_S | LongMemEval_M |
| --- | ---: | ---: |
| Held-out recall, all evidence in the packet (327 questions) | 82.9% | 78.6% |
| Mean packet tokens, held-out | 3,941 | 6,230 |
| Dev recall (47 questions) | 83.0% | 70.2% |

```mermaid
xychart-beta
  title "Junk: units per prompt that should come back empty (dev)"
  x-axis ["Off-history", "Time phrase", "Cross-history", "Evidence removed"]
  y-axis "False inclusions per prompt" 0 --> 26
  bar [4.81, 3.37, 7.80, 6.34]
  bar [13.93, 20.37, 24.10, 24.09]
```

Shorter bars: _S. Taller bars: _M.

Recall drops about 4 points on held-out (dev's 13-point drop overstated it; dev is 47 questions). Junk goes up 3 to 6 times on every tier. Time phrases get hit hardest (3.37 to 20.37), since a history that big has something on almost every date. Faster search won't fix this: the bars are set relative to what the search finds, and in a bigger history more things look a little relevant.

## What to do

**Update, 2026-12-25.** The words of each session are now kept between searches, in memory (`searchUnits` in packet.ts), which is most of 1 below. The timings above are from before that. On a made-up history of 1M tokens, a message went from about 2 s to 0.7 s, with the same packets.

Speed, in order of payoff:

1. **Keep each turn's words.** Cache the word list and stems per turn text, the way embeddings already are. That removes the biggest piece of the profile with no change to what search returns.
2. **Keep the index between messages.** Add new turns to the BM25 indexes as they come instead of building them again, so a message's cost follows the query, not the history.
3. **Save the index with the history**, so opening the app cold doesn't pay to build it.
4. **Measure on a phone**, and rerun `scale-bench.ts` on each release so a slowdown shows up as a number. NumPy and SciPy do this with airspeed velocity.

Quality, harder:

- Junk bars that know the history's size, so a bigger history needs a better match to get in.
- Time phrases as a boost, not a pull of everything from that day.
- A held-out junk set, so the _M numbers aren't dev-only.

## Reproduce

```
node --max-old-space-size=6000 --experimental-strip-types --no-warnings evals/loop/scale-bench.ts --data <longmemeval_m cut> --stack 1,2,4,8
```

The _M cut comes from `evals/scripts/split-longmemeval-m.py` (PR #97), which streams the 2.7 GB file. On the default LongMemEval_S file, each history is about 115K tokens, so stack more: `--stack 10,20,40,80`.
