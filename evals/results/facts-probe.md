# Facts per exchange

`evals/loop/facts-probe.py`: 40 random exchanges from 20 real chats (`evals/data/picked`; numbers only, the chats
stay private), 30 hand-written facts worth remembering, 18 exchanges with none. A fact counts as found when an extracted one is close to it in potion-retrieval-32M.

| model | key facts found | extracted facts right | quiet when nothing to keep | facts per exchange |
|---|---|---|---|---|
| Qwen3 0.6B | 3% | 1% | 0% | 4.3 |
| LFM2 1.2B | 40% | 8% | 0% | 6.0 |
| Qwen3 1.7B | 50% | 13% | 0% | 3.6 |
| Qwen3 4B | 53% | 14% | 6% | 3.4 |

By hand, Qwen3 4B finds most real facts (the match undercounts), but it never stays quiet and often writes up what the
assistant said as the user's. Next: a yes/no "anything worth keeping?" gate scored by log-probability, and extracting
from the user's message alone.
