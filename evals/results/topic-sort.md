# Topic sort

Topics are named by the reply model now (each reply ends with a hidden `<topics>` line), and Potion only files turns
without names (older history, side threads) under the named topic closest to them. Why: Potion finding topics on its
own sorted real chats into mush (second half of this file).

## Filing unnamed turns

`evals/loop/topic-sort.ts`, potion-base-8M. Every other labeled user turn gets its true topic as its name, standing in
for the reply model, and the rest are scored. `route` is the cosine a turn needs to be filed at all; `reply` mixes in
the assistant turn being answered. Shipped: reply 3, route 0.5.

Real chats: 20 chats, 2,858 user turns; 236 turns in 3 of them hand-labeled with 19 topics, 118 scored:

| reply | route | right | wrong | unlabeled | right when filed |
|---|---|---|---|---|---|
| 0 | 0.3 | 40.3% | 54.6% | 5.0% | 42.5% |
| 0 | 0.5 | 29.4% | 28.6% | 42.0% | 50.7% |
| 3 | 0.3 | 63.0% | 36.1% | 0.8% | 63.6% |
| **3** | **0.5** | **58.0%** | **31.9%** | **10.1%** | **64.5%** |
| 3 | 0.6 | 54.6% | 22.7% | 22.7% | 70.7% |

LongMemEval: 20 dev haystacks, sessions glued in threes, a session standing in for a topic (about 50 per haystack):

| reply | route | right | wrong | unlabeled | right when filed |
|---|---|---|---|---|---|
| 0 | 0.3 | 83.5% | 14.3% | 2.2% | 85.4% |
| 0 | 0.5 | 76.5% | 8.8% | 14.7% | 89.7% |
| 3 | 0.3 | 79.8% | 20.0% | 0.1% | 79.9% |
| **3** | **0.5** | **79.1%** | **18.8%** | **2.1%** | **80.8%** |

Mixing in the reply is what makes real chats work (42% to 63%) and costs LongMemEval a little. Not measured: how well
the reply model names topics, and how often it reuses a name. That needs real use or an API run.

The hand labels are private and belong in the beep-eval-chats dataset as `topic-sort/gold-labels.json`.

## Stay margin: tried, left off

`--stay` keeps an unnamed turn on the topic of the user turn before it unless another topic beats that by the margin,
the rule that won the thread-sorting probe ([sorter-probe.md](sorter-probe.md)). It's in `labelTopics`, off by default.

The table above names every other labeled turn, so an unnamed turn's turn before always carries its true topic. That
hands `--stay` (and the short-turn rule) the answer. `--split late` names only each topic's later half and scores the
earlier half, so every scored run starts right after another topic's named turn and must notice the switch.

LongMemEval, reply 3:

| split | route | stay | right | wrong | unlabeled | right when filed |
|---|---|---|---|---|---|---|
| alternate | 0.5 | 0 | 79.1% | 18.8% | 2.1% | 80.8% |
| late | 0.5 | **0** | **62.0%** | 34.0% | 4.0% | 64.6% |
| late | 0.5 | 0.05 | 62.0% | 34.4% | 3.6% | 64.4% |
| late | 0.5 | 0.1 | 61.6% | 35.1% | 3.4% | 63.7% |
| late | 0.5 | 0.2 | 59.4% | 37.4% | 3.2% | 61.4% |
| late | 0.5 | 0.3 | 55.9% | 41.3% | 2.8% | 57.5% |
| late | 0.3 | 0 | 63.8% | 35.9% | 0.3% | 64.0% |
| late | 0.3 | 0.2 | 60.8% | 38.9% | 0.3% | 61.0% |

- Staying only costs here: centroids plus the mixed-in reply already tell LongMemEval's tidy topics apart, so
  stickiness adds no right answers and keeps turns on the old topic at every switch.
- The alternate split flatters filing by about 17 points. Real-chat numbers above (58%) likely have the same lift.
- Not run: `--split late --stay` on the hand-labeled real chats, where turns like "merge 19" barely name their topic and
  stickiness helped in the probe. That needs `topic-sort/gold-labels.json`, which isn't in the dataset yet. Until then
  `stay` stays 0.

## Before: Potion finding topics on its own

`git show dd773ab:evals/loop/topic-sort.ts`, potion-base-8M. Short version: Potion alone sorts LongMemEval's long, tidy turns fine and
real casual chat badly. Every setting tried on real chats either splits them into hundreds of fragments or pulls most
turns into a few huge topics named after filler words.

### Real chats (hand labels)

20 of the longest real chats (`evals/data/picked`, 2,858 user turns, 320 sessions after 30-minute gap splits). In 3 of
them, 236 user turns were hand-labeled with 19 topics (`--gold`). Pairwise scores are over those turns only, while
the sorter sees all 20 chats.

| reply | join | stay | side | precision | recall | F1 | topics | extra labels |
|---|---|---|---|---|---|---|---|---|
| 0 | 0.65 | 0.2 | 0.6 | 0.443 | 0.043 | 0.079 | 973 | 18.5% |
| 0 | 0.4 | 0.5 | 0.6 | 0.337 | 0.364 | 0.350 | 56 | 12.5% |
| 1 | 0.5 | 0.5 | 0.6 | 0.446 | 0.353 | 0.394 | 90 | 10.6% |
| 2 | 0.5 | 0.3 | 0.6 | 0.426 | 0.493 | 0.457 | 99 | 11.6% |
| **3** | **0.5** | **0.4** | **0.7** | **0.508** | **0.427** | **0.464** | **94** | **2.1%** |
| 3 | 0.5 | 0.5 | 0.8 | 0.443 | 0.469 | 0.456 | 94 | 0.0% |

`reply` mixes the assistant turn being answered into the turn's vector. It's the only change that helped much, since
real turns ("merge 19", "it's not loading") barely name their topic. Scored with each chat as its topic instead of hand
labels, it moves F1 from 0.22 to 0.37 at the bold setting.

The F1 flatters it. At the bold setting the chats are dominated by four topics of about 400 to 800 turns each, named
after the most common filler words, plus a tail of tiny ones. Dropping `reply` and raising `join` only trades that
for hundreds of small topics with the same kind of names. Subtracting the history's mean vector first (centering)
peaked at F1 0.39.

The hand labels come from one labeler, cover 3 chats, and were also used to pick the setting, so 0.46 is optimistic.

### LongMemEval

The first 20 dev haystacks, sessions glued in threes so the topic changes mid-session. A session stands in for a topic.

| reply | join | stay | side | precision | recall | F1 | topics/session | false extras | mixed hits |
|---|---|---|---|---|---|---|---|---|---|
| 0 | 0.65 | 0.2 | 0.7 | 0.720 | 0.695 | 0.707 | 1.65 | 0.6% | 24/120 |
| 0 | 0.65 | 0.4 | 0.7 | 0.470 | 0.913 | 0.621 | 0.88 | 0.4% | 22/120 |
| 3 | 0.65 | 0.2 | 0.7 | 0.480 | 0.763 | 0.590 | 0.89 | 0.3% | 31/120 |
| 3 | 0.5 | 0.4 | 0.7 | 0.154 | 0.974 | 0.265 | 0.28 | 0.0% | 16/120 |

The setting that is best on real chats merges nearly everything here: LongMemEval's long, formal turns sit closer
together, so one cosine cutoff can't fit both kinds of writing.

### What it would take

Finding topics needs something that can read casual speech: the reply model naming the topic as part of its turn (the
plan's "tagging rides on the reply call"), with Potion only matching each turn to topics that already have names.
