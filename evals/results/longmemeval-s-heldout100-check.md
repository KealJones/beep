# Held-out check of the dev-tuned bars: LongMemEval_S recall

Run once, free, at the shipped settings on 47 answerable dev questions and 95 answerable held-out questions ([slices/longmemeval-s-heldout100.json](../slices/longmemeval-s-heldout100.json): 100 from the held-out pool, stratified by type, seed 20261130, fixed before this ran). Embedding veto on (potion-base-8M). No model calls. Nothing was retuned on these numbers. One question is 2.1% on dev and 1.1% on held-out; intervals are 95% bootstraps over questions.

## Shipped settings, dev against held-out

| Profile | Split | Answerable | All evidence in packet, whole | Readable (pointers open in the searches) | Plain BM25 top-k, whole | Mean packet tokens |
| --- | --- | --- | --- | --- | --- | --- |
| claude | dev | 47 | 78.7% (66.0% to 89.4%) | 80.9% (70.2% to 91.5%) | 76.6% | 3,546 |
| claude | held-out | 95 | 78.9% (70.5% to 86.3%) | 78.9% (70.5% to 86.3%) | 83.2% | 3,550 |
| small-local | dev | 47 | 66.0% (53.2% to 78.7%) | - | 59.6% | 1,348 |
| small-local | held-out | 95 | 67.4% (57.9% to 76.8%) | - | 69.5% | 1,328 |

Packet against plain BM25 top-k (same units, same ceiling, nothing else), whole recall:

| Profile | Split | Difference | 95% interval | Only the packet | Only BM25 |
| --- | --- | --- | --- | --- | --- |
| claude | dev | +2.1 | +0.0 to +6.4 | 1 | 0 |
| claude | held-out | -4.2 | -9.5 to +0.0 | 1 | 5 |
| small-local | dev | +6.4 | -6.4 to +19.1 | 7 | 4 |
| small-local | held-out | -2.1 | -10.5 to +6.3 | 8 | 10 |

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

Written after the one run; nothing below changed a setting.

- **Overall recall held.** At shipped settings, claude finds all the evidence for 78.9% of held-out questions against 78.7% on dev, and small-local 67.4% against 66.0%. Readable recall on claude went from 80.9% to 78.9%: on held-out, whole and readable are equal, so no question was saved by a pointer.
- **The packet's edge over plain BM25 didn't carry over.** On dev the claude packet beat BM25 top-k by one question; on held-out BM25 gets 5 questions whole that the packet doesn't and the packet gets 1 that BM25 doesn't (-4.2 points, interval -9.5 to 0.0). Small-local goes from +6.4 to -2.1. BM25 top-k fills the whole ceiling (7,886 tokens on claude's dev slice against the packet's 3,550), so this is a smaller packet losing a few questions to a bigger one, not a better ranking losing to a worse one. Still, "the builder beats plain retrieval" isn't shown.
- **minScore looks overfit on both profiles.** It was set as the highest bar that loses no dev question (claude 0.17, one notch from a cliff; small-local 0.25, called the cliff). On held-out it costs claude 2 readable questions (1 whole) and small-local 6 whole questions against 2 on dev; small-local's gap is just over the 2-point line. It buys false-inclusion cuts on should-be-empty prompts, which this check doesn't measure, so the trade needs a fresh look, but not on these 100 questions.
- **The other bars hold on recall.** The embedding veto and the pointer floor cost nothing on either split, and the tally gate costs the same share on both. The pointer tier costs one whole dev question and none on held-out. Two are under the rule's line only because one question is: small-local's unit gate gains a question on dev and loses one on held-out, and claude's relative cutoff (minConfidence) gains one on dev and loses one net on held-out. Their direction flipped; one question can't say more.
- **What this doesn't check:** what each bar buys. Every bar exists to cut tokens or false inclusions, and the should-be-empty sets have their own held-out tiers for that. Token savings did carry over (the table's last two token columns).

These 100 questions are now seen. The other 337 of the held-out pool stay unseen for headline runs.
