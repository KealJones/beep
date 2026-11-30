# Topic sort thresholds

`node --experimental-strip-types evals/loop/topic-sort.ts` on the first 20 dev haystacks with potion-base-8M, every 3
LongMemEval sessions glued into one so the topic also changes mid-session. A session stands in for a topic, so
precision is a floor: two sessions about the same thing count as a mistake.

| join | stay | side | precision | recall | F1 | topics/session | false extras | mixed hits |
|---|---|---|---|---|---|---|---|---|
| 0.55 | 0 | 0.6 | 0.385 | 0.464 | 0.421 | 1.99 | 3.2% | 27/120 |
| 0.55 | 0.1 | 0.6 | 0.369 | 0.681 | 0.479 | 1.44 | 2.3% | 29/120 |
| 0.55 | 0.2 | 0.6 | 0.292 | 0.809 | 0.429 | 1.08 | 1.8% | 27/120 |
| 0.55 | 0.3 | 0.6 | 0.245 | 0.893 | 0.384 | 0.78 | 1.6% | 28/120 |
| 0.6 | 0 | 0.6 | 0.604 | 0.363 | 0.454 | 2.58 | 4.0% | 25/120 |
| 0.6 | 0.1 | 0.6 | 0.567 | 0.596 | 0.582 | 1.86 | 3.0% | 31/120 |
| 0.6 | 0.2 | 0.6 | 0.469 | 0.765 | 0.582 | 1.32 | 2.6% | 32/120 |
| 0.6 | 0.3 | 0.6 | 0.405 | 0.867 | 0.552 | 0.99 | 1.9% | 33/120 |
| 0.65 | 0 | 0.6 | 0.734 | 0.237 | 0.359 | 3.21 | 4.8% | 27/120 |
| 0.65 | 0.1 | 0.6 | 0.771 | 0.480 | 0.592 | 2.32 | 3.2% | 32/120 |
| **0.65** | **0.2** | **0.6** | **0.705** | **0.687** | **0.696** | **1.64** | **3.0%** | **35/120** |
| 0.65 | 0.3 | 0.6 | 0.590 | 0.816 | 0.685 | 1.20 | 2.2% | 39/120 |
| 0.7 | 0 | 0.6 | 0.855 | 0.140 | 0.241 | 3.84 | 5.6% | 38/120 |
| 0.7 | 0.1 | 0.6 | 0.868 | 0.339 | 0.488 | 2.91 | 4.1% | 31/120 |
| 0.7 | 0.2 | 0.6 | 0.832 | 0.592 | 0.692 | 2.01 | 3.5% | 40/120 |
| 0.7 | 0.3 | 0.6 | 0.742 | 0.769 | 0.755 | 1.42 | 2.7% | 44/120 |

Shipped: join 0.65, stay 0.2, side 0.6. 0.7/0.3 scores a little higher, but the glued sessions change topic only twice
each, so a stickier sort is rewarded more here than it would be in one long real chat that jumps around.

Earlier sweeps without gluing (side 0.3 to 0.65) showed the same shape, rewarding stay even more; side 0.6 cut false
extras from about 8% to 2 to 3% at the same F1.

What this doesn't do well: a turn that mixes two subjects gets both labels only about 30% of the time (mixed hits). One
sentence's static embedding is a weak signal. About 40% of the topics hold a single turn (626 of 1,561), which the sidebar hides.

Not measured: whether labels help the packet. Per the plan they stay out of it until they beat plain retrieval.
