# Cost estimate: 3 real-chat (hand, each chat padded with filler to 250,000 tokens) questions × 1 run(s), claude profile

Reader claude-haiku-5-5, judge claude-opus-5-5. Token counts are estimates (about 3.5 characters per token). A real run lands between the two tables: readers search when they need to, not always or never. The --max-cost check uses the ceiling. Cost caveats: Haiku 5.5 bills prompts over 100K tokens at 5x, which every full-history call crosses; prompt caching isn't modeled, though in a long chat a cached history costs about a tenth; each question pays for its own compaction summaries, which a real chat spreads over many turns.

## Ceiling: every arm that can search uses every search it's allowed. Total **$1.49**

| Arm | Reader input tokens | Summarizer input tokens | Packet or context tokens | Searches | Arm cost / question | Judge cost / question | Total cost, judge included |
| --- | --- | --- | --- | --- | --- | --- | --- |
| packet | 10,075 | 0 | 422 | 3.0 | $0.0016 | $0.0037 | $0.02 |
| compaction | 17,524 | 286,459 | 17,432 | 0.0 | $0.1755 | $0.0037 | $0.36 |
| full | 724,724 | 0 | 179,473 | 3.0 | $0.3651 | $0.0037 | $1.11 |

## Floor: no arm searches. Total **$0.66**

| Arm | Reader input tokens | Summarizer input tokens | Packet or context tokens | Searches | Arm cost / question | Judge cost / question | Total cost, judge included |
| --- | --- | --- | --- | --- | --- | --- | --- |
| packet | 770 | 0 | 422 | 0.0 | $0.0005 | $0.0037 | $0.01 |
| compaction | 17,524 | 286,459 | 17,432 | 0.0 | $0.1755 | $0.0037 | $0.36 |
| full | 179,795 | 0 | 179,473 | 0.0 | $0.0919 | $0.0037 | $0.29 |
