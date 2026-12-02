# Topic sort

What ships: the reply model names each user message's topics as `area / thread` on a hidden last line, core's
`topicTree` merges look-alike names with Potion and fades threads by time (packages/core/src/topics.ts). Turns without
names stay untagged. This file is the evidence for that, newest first.

## Nested names, not flat ones

A Haiku run on 160 real user turns from 8 chats, interleaved into one stream, naming each turn's topics with the list
of names so far, with `evals/loop/topic-naming.py` (chunks, prompts and scorer; the stream and labels are private and
stay out of git). Numbers only.

| names | what came out |
|---|---|
| flat (closed PR #5) | 47 names, about 8 per chat, 12 of them spanning chats: fragmented and mixed |
| `area / thread` | 7 areas, matching the real projects; a clean project landed in one area 20 of 20 times. But 73 threads, far too fine |

The instruction that worked is core's `TOPICS_NOTE`, which has since gained one unmeasured sentence asking for coarser threads (below). The threads need a merge step, so `topicTree` treats names Potion
(potion-base-8M) reads as the same at cosine 0.85 or above as one thread within an area, and areas likewise. That bar
only merges near-identical names:

| pair | cosine |
|---|---|
| kernel crash / kernel crash fix | 0.903 |
| squiggle / squiggle agent | 0.891 |
| tilde / tilde engine | 0.867 |
| beep / beep app | 0.845 |
| sidebar ui / sidebar design | 0.772 |
| nested topics / topic nesting | 0.718 |
| topic sorter / topic sort eval | 0.698 |
| home / house | 0.653 |

### Merging the Haiku run's names

`evals/loop/topic-merge.ts <folder>` runs core's `topicTree` over that run's labels (every name on every turn, so 78
threads where the first-name count above says 73) and prints counts only. A merged thread holds several names; it's a
wrong merge when its turns come from more than one source chat. The last column is the share of same-thread turn pairs
that come from one chat (higher is cleaner; exact names start at 85.6%, since a few names were reused across chats). The rows marked "not in core" are candidate rules, measured here only.

| merge | areas | threads | merged threads | merged threads mixing chats | same-thread turn pairs from one chat |
|---|---|---|---|---|---|
| exact names only | 7 | 78 | 0 | 0 | 85.6% of 209 |
| cosine 0.85 | 7 | 78 | 0 | 0 | 85.6% of 209 |
| cosine 0.8 | 7 | 78 | 0 | 0 | 85.6% of 209 |
| cosine 0.75 | 7 | 78 | 0 | 0 | 85.6% of 209 |
| cosine 0.7 | 7 | 78 | 0 | 0 | 85.6% of 209 |
| cosine 0.6 | 7 | 77 | 1 | 1 | 84.2% of 215 |
| cosine 0.5 | 7 | 75 | 3 | 2 | 80.1% of 251 |
| first word (not in core) | 7 | 76 | 1 | 1 | 83.9% of 218 |
| any word (not in core) | 7 | 49 | 9 | 1 | 37.3% of 1545 |
| new name after same area joins it (not in core) | 7 | 23 | 14 | 6 | 52.9% of 1395 |
| content 0.9 (not in core) | 7 | 77 | 1 | 0 | 85.7% of 210 |
| content 0.85 (not in core) | 7 | 77 | 1 | 0 | 85.7% of 210 |
| content 0.8 (not in core) | 7 | 75 | 2 | 0 | 87.4% of 239 |
| content 0.75 (not in core) | 7 | 68 | 4 | 1 | 65.4% of 534 |
| content 0.7 (not in core) | 7 | 63 | 4 | 1 | 55.6% of 879 |
| content + reply 0.9 (not in core) | 7 | 77 | 1 | 0 | 85.7% of 210 |
| content + reply 0.85 (not in core) | 7 | 76 | 2 | 1 | 85.6% of 216 |
| content + reply 0.8 (not in core) | 7 | 67 | 4 | 1 | 49.5% of 778 |
| content + reply 0.75 (not in core) | 7 | 58 | 5 | 1 | 32.9% of 1610 |
| content + reply 0.7 (not in core) | 7 | 50 | 5 | 2 | 34.2% of 2071 |

- **No cosine bar works.** From 0.85 down to 0.70 not one thread merges: the 78 aren't look-alike names, they're
  differently worded pieces of work (about 10 per chat for 20 turns). The first merge comes at 0.6, and it's a wrong one. The default stays 0.85: it's harmless here and still catches true near-duplicates.
- **Name rules don't either.** Joining threads on the same first word saves 2 threads, wrongly. Joining on any shared
  word chains most of one area into a single thread across 5 chats (78 to 49, but only 37% of same-thread pairs from one chat).
  Joining a new name to the area's previous thread gets 23 threads but 53%, since in an interleaved stream the turn
  before is often another chat in the same project.
- **Content merging doesn't either.** Within an area, the two threads whose turns' Potion centroids are closest join
  while that cosine reaches the bar (it would fit core: it runs on saved turns after a reply, with no model call). At
  0.8 on the user's words it's clean but saves only 3 threads; at 0.75 it saves 10 by chaining turns from several chats
  into one thread (65% of pairs from one chat). Mixing in the reply (truncated to about 350 characters in this run)
  makes it worse at every bar. Short casual turns sit too close together in Potion for one bar to separate pieces of
  work from chats.
- The run already showed the model the list of names so far, so offering names alone didn't stop the splitting.

Next step: coarser threads at the source. `TOPICS_NOTE` now says a thread is work that lasts days, like a PR or a
feature, not one question. That wording is unmeasured: re-run the naming test with it (`evals/loop/topic-naming.py`, whose
instruction a test keeps equal to `TOPICS_NOTE`) on a Claude plan, then `topic-merge.ts` on the new labels.

## Filing unnamed turns: research, not shipped

`evals/loop/topic-sort.ts`, potion-base-8M. Some labeled user turns get their true topic as their name, standing in for
the reply model; the rest are filed under the thread whose named turns' centroid is closest. `route` is the cosine a
turn needs to be filed at all; `reply` mixes in the assistant turn being answered. Closed PR #5 shipped this for old,
unnamed turns at reply 3, route 0.5. The app no longer does it.

The honest split is `--split late`: it names only each thread's later half and scores the earlier half, so every scored
run starts right after another thread's turns. `--split alternate` (#5's) names every other turn, so the turn before an
unnamed one always carries its true topic, which leaks the answer.

LongMemEval, 20 dev haystacks, sessions glued in threes, a session standing in for a thread. `--split late` (2,250 turns scored):

| reply | route | right | wrong | unlabeled | right when filed |
|---|---|---|---|---|---|
| 0 | 0 | 73.0% | 26.9% | 0.1% | 73.1% |
| 0 | 0.3 | 72.4% | 24.7% | 2.9% | 74.6% |
| 0 | 0.5 | 62.4% | 15.5% | 22.1% | 80.1% |
| 0 | 0.6 | 44.8% | 6.8% | 48.4% | 86.8% |
| 3 | 0 | 63.9% | 36.0% | 0.1% | 63.9% |
| 3 | 0.3 | 63.8% | 35.9% | 0.3% | 64.0% |
| 3 | 0.5 | 62.0% | 34.0% | 4.0% | 64.6% |
| 3 | 0.6 | 56.4% | 28.9% | 14.7% | 66.1% |

`--split alternate`, for comparison (2,382 turns scored):

| reply | route | right | wrong | unlabeled | right when filed |
|---|---|---|---|---|---|
| 0 | 0 | 84.3% | 15.6% | 0.1% | 84.4% |
| 0 | 0.3 | 83.5% | 14.3% | 2.2% | 85.4% |
| 0 | 0.5 | 76.5% | 8.8% | 14.7% | 89.7% |
| 0 | 0.6 | 62.5% | 4.9% | 32.6% | 92.8% |
| 3 | 0 | 79.8% | 20.1% | 0.1% | 79.9% |
| 3 | 0.3 | 79.8% | 20.0% | 0.1% | 79.9% |
| 3 | 0.5 | 79.1% | 18.8% | 2.1% | 80.8% |
| 3 | 0.6 | 77.0% | 17.0% | 6.0% | 81.9% |

Both tables match #6's numbers for the same settings, so the port to nested labels changed nothing about filing.

- The leak was worth about 17 points: 79.1% right at the shipped setting with alternate, 62.0% with late.
- Real chats are worse. With #5's alternate split, 58.0% of 118 hand-labeled turns were filed right; with the leak
  fixed it's about 40%. Those hand labels are private and not in the dataset yet (`topic-sort/gold-labels.json`), so
  that run isn't repeated here; `--chats evals/data/picked --gold FILE` runs it, with an area column, once they are.
- That's why old turns stay untagged: a label that's wrong more often than right is worse than none.

### Stay margin: tried, left off (#6)

Keeping an unnamed turn on the topic of the user turn before it unless another topic beats that by a margin won the
thread-sorting probe ([sorter-probe.md](sorter-probe.md)), but only cost on LongMemEval filing. The port drops it; #6's runs:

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

## Before: Potion finding topics on its own

`git show dd773ab:evals/loop/topic-sort.ts` (on the closed `topic-names` branch), potion-base-8M. Short version: Potion alone sorts LongMemEval's long, tidy turns fine and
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
