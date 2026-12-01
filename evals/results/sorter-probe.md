# Sorter probe

Can a small model, or the embedder alone, sort an endless chat into threads? `evals/loop/sorter-probe.py`: 20 real
chats (`evals/data/picked`) interleaved into one stream of 972 exchanges, each chat standing in for a thread, 191
switches. Each exchange goes to an earlier thread or NEW, given the true history so far. Numbers only; the chats stay
private.

| method | all | stay right | switches caught |
|---|---|---|---|
| always stay | 80.3% | 100% | 0% |
| potion-retrieval-32M, closest thread | 55.5% | 57.3% | 47.6% |
| **potion-retrieval-32M, stay unless beaten by 0.2** | **84.3%** | 98.6% | 25.7% |
| Qwen3 4B, best stay bonus | 79.4% | 98.5% | 1.6% |
| Qwen3 1.7B, best stay bonus | 67.5% | 81.8% | 8.9% |
| LFM2 1.2B | never beats always stay | | |
| Qwen3 0.6B | 18.1% at best | | |

Models pick from the 5 closest threads (the right one is among them 96.7% of the time), scored by the log-probability
of each option's letter, with a sweep of bonuses for the previous thread. At low bonus they jump around, at high bonus
they always stay; none has the middle ground the margin rule has. LFM3 1.7B failed a "say OK" check under
transformers' remote code, so it's untested, not bad. Gemma 3 1B and Llama 3.2 1B are gated and weren't run.

The margin rule didn't carry over to filing unnamed turns under named topics on LongMemEval (topic-sort.md). Real
casual chat is where it helped here, so that's the case to test next.
