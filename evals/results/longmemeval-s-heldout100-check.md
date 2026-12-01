# Held-out check of the dev-tuned bars: LongMemEval_S recall

Run once, free, at the shipped settings on 47 answerable dev questions and 95 answerable held-out questions ([slices/longmemeval-s-heldout100.json](../slices/longmemeval-s-heldout100.json): 100 from the held-out pool, stratified by type, seed 20261130, fixed before this ran). Embedding veto on (potion-base-8M). No model calls. Nothing was retuned on these numbers. One question is 2.1% on dev and 1.1% on held-out; intervals are 95% bootstraps over questions.

## Shipped settings, dev against held-out

| Profile | Split | Answerable | All evidence in packet, whole | Readable (pointers open in the searches) | Mean packet tokens | BM25 at the packet's tokens, whole | Its mean tokens | BM25 filled to the ceiling, whole | Its mean tokens |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| claude | dev | 47 | 78.7% (66.0% to 89.4%) | 80.9% (70.2% to 91.5%) | 3,546 | 66.0% | 3,520 | 76.6% | 7,886 |
| claude | held-out | 95 | 78.9% (70.5% to 86.3%) | 78.9% (70.5% to 86.3%) | 3,550 | 66.3% | 3,520 | 83.2% | 7,787 |
| small-local | dev | 47 | 66.0% (53.2% to 78.7%) | - | 1,348 | 44.7% | 1,322 | 59.6% | 2,476 |
| small-local | held-out | 95 | 67.4% (57.9% to 76.8%) | - | 1,328 | 52.6% | 1,298 | 69.5% | 2,462 |

Packet against plain BM25 top-k (same units, nothing else), whole recall: held to each question's own packet size, and filled to the profile's ceiling:

| Profile | Split | BM25 | Difference | 95% interval | Only the packet | Only BM25 |
| --- | --- | --- | --- | --- | --- | --- |
| claude | dev | at the packet's tokens | +12.8 | +4.3 to +23.4 | 6 | 0 |
| claude | dev | filled to the ceiling | +2.1 | +0.0 to +6.4 | 1 | 0 |
| claude | held-out | at the packet's tokens | +12.6 | +6.3 to +18.9 | 12 | 0 |
| claude | held-out | filled to the ceiling | -4.2 | -9.5 to +0.0 | 1 | 5 |
| small-local | dev | at the packet's tokens | +21.3 | +10.6 to +34.0 | 10 | 0 |
| small-local | dev | filled to the ceiling | +6.4 | -6.4 to +19.1 | 7 | 4 |
| small-local | held-out | at the packet's tokens | +14.7 | +7.4 to +23.2 | 15 | 1 |
| small-local | held-out | filled to the ceiling | -2.1 | -10.5 to +6.3 | 8 | 10 |

## What each bar costs

Each row turns one bar off and keeps everything else shipped. Lost / gained counts the questions whose evidence is all in the packet with the bar off but not on, and the reverse; the share in brackets is the bar's net effect on recall. Tokens saved is the mean packet the bar trims. The rule, fixed before the run: a bar looks overfit when its net cost on held-out is at least 2 points worse than on dev and at least 2 questions. The unit gate's row keeps the gate's probability computed (bar at the smallest number above 0), so the pointer tier still runs.

| Profile | Bar | Recall | Dev: lost / gained (net) | Held-out: lost / gained (net) | Dev: tokens saved | Held-out: tokens saved | Verdict |
| --- | --- | --- | --- | --- | --- | --- | --- |
| claude | minScore | whole | 0 / 0 (+0.0) | 1 / 0 (-1.1) | 0 | 100 | holds |
| claude | minScore | readable | 0 / 0 (+0.0) | 2 / 0 (-2.1) | 0 | 100 | **looks overfit** |
| claude | unitGate | whole | 0 / 0 (+0.0) | 0 / 0 (+0.0) | -9 | 0 | holds |
| claude | unitGate | readable | 0 / 0 (+0.0) | 0 / 0 (+0.0) | -9 | 0 | holds |
| claude | embedFloor | whole | 0 / 0 (+0.0) | 0 / 0 (+0.0) | 382 | 214 | holds |
| claude | embedFloor | readable | 0 / 0 (+0.0) | 0 / 0 (+0.0) | 382 | 214 | holds |
| claude | pointerGate | whole | 1 / 0 (-2.1) | 0 / 0 (+0.0) | 385 | 549 | holds (costs less on held-out) |
| claude | pointerGate | readable | 0 / 0 (+0.0) | 0 / 0 (+0.0) | 385 | 549 | holds |
| claude | pointerFloor | whole | 0 / 0 (+0.0) | 0 / 0 (+0.0) | 2 | 4 | holds |
| claude | pointerFloor | readable | 0 / 0 (+0.0) | 0 / 0 (+0.0) | 2 | 4 | holds |
| claude | tallyGate | whole | 0 / 0 (+0.0) | 0 / 0 (+0.0) | 0 | 0 | holds |
| claude | tallyGate | readable | 0 / 0 (+0.0) | 0 / 0 (+0.0) | 0 | 0 | holds |
| claude | minConfidence | whole | 0 / 1 (+2.1) | 2 / 1 (-1.1) | 1,683 | 1,396 | holds |
| claude | minConfidence | readable | 0 / 2 (+4.3) | 2 / 1 (-1.1) | 1,683 | 1,396 | holds |
| small-local | minScore | whole | 2 / 0 (-4.3) | 6 / 0 (-6.3) | 163 | 158 | **looks overfit** |
| small-local | unitGate | whole | 0 / 1 (+2.1) | 1 / 0 (-1.1) | 137 | 192 | holds |
| small-local | embedFloor | whole | 0 / 0 (+0.0) | 0 / 0 (+0.0) | 74 | 63 | holds |
| small-local | tallyGate | whole | 1 / 0 (-2.1) | 2 / 0 (-2.1) | 80 | 79 | holds |
| small-local | minConfidence | whole | 0 / 1 (+2.1) | 1 / 2 (+1.1) | 66 | 86 | holds |

Bars:

- `minScore`: absolute bar: empty packet when no unit scores this share of the best possible.
- `unitGate`: unit gate: units under this evidence probability stay out.
- `embedFloor`: embedding veto: gate-kept units under this cosine to the message stay out.
- `pointerGate`: pointer tier: medium units shrink to a one-line pointer, at most maxPointers.
- `pointerFloor`: pointer floor: medium units under this cosine drop instead of becoming pointers.
- `tallyGate`: tally gate: counting-question pieces face the unit gate's bar.
- `minConfidence`: relative cutoff: units under this share of the best match stay out.

Flagged by the rule: claude minScore (readable), small-local minScore (whole).

## What it says

Written after the run; nothing below changed a setting. The matched-token BM25 columns were added after the first run (same code and data, free); every other number is unchanged.

- **Overall recall held.** At shipped settings, claude finds all the evidence for 78.9% of held-out questions against 78.7% on dev, and small-local 67.4% against 66.0%. Readable recall on claude went from 80.9% to 78.9%: on held-out, whole and readable are equal, so no question was saved by a pointer.
- **At the same tokens, the packet beats plain BM25 on both splits.** Held to each question's own packet size, BM25 top-k gets 66.3% of held-out questions whole on claude against the packet's 78.9% (+12.6 points, 12 questions only the packet gets, none only BM25), and 52.6% against 67.4% on small-local (+14.7). Dev shows the same: +12.8 and +21.3. BM25 filled to the whole ceiling does better than the packet on held-out (claude -4.2 points, small-local -2.1), but only by using about 2.2 times the tokens (7,787 against 3,550 on claude's held-out). So the edge that holds is the one that matters for a lean packet; "beats BM25 given twice the room" doesn't.
- **minScore is borderline on both profiles.** It was set as the highest bar that loses no dev question (claude 0.17, one notch from a cliff; small-local 0.25, called the cliff). On claude it costs 2 readable held-out questions (1 whole) and none on dev: net 2.1 points against the rule's 2.0. On small-local it costs 6 held-out questions against 2 on dev, net 2.06 points: less a sign of overfitting than a bar that costs recall on both splits. Both sit right at the line. It buys false-inclusion cuts on should-be-empty prompts, which this check doesn't measure, so the trade needs a fresh look, but not on these 100 questions.
- **The other bars hold on recall.** The embedding veto and the pointer floor cost nothing on either split, and the tally gate costs the same share on both. The pointer tier costs one whole dev question and none on held-out. Two are under the rule's line only because one question is: small-local's unit gate gains a question on dev and loses one on held-out, and claude's relative cutoff (minConfidence) gains one on dev and loses one net on held-out. Their direction flipped; one question can't say more.
- **What this doesn't check:** what each bar buys. Every bar exists to cut tokens or false inclusions, and the should-be-empty sets have their own held-out tiers for that. Token savings did carry over (the table's last two token columns).

These 100 questions are now seen. `--split held-out` leaves them out and runs the other 337.
