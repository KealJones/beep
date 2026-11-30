# Cost estimate: 3 real-chat (hand) questions × 1 run(s), claude profile

Reader claude-haiku-5-5, judge claude-opus-5-5. Token counts are estimates (about 3.5 characters per token). A real run lands between the two tables: readers search when they need to, not always or never. The --max-cost check uses the ceiling. Cost caveats: Haiku 5.5 bills prompts over 100K tokens at 5x, which every full-history call crosses; prompt caching isn't modeled, though in a long chat a cached history costs about a tenth; each question pays for its own compaction summaries, which a real chat spreads over many turns.

## Ceiling: every arm that can search uses every search it's allowed. Total **$0.04**

| Arm | Reader input tokens | Summarizer input tokens | Packet or context tokens | Searches | Arm cost / question | Judge cost / question | Total cost, judge included |
| --- | --- | --- | --- | --- | --- | --- | --- |
| packet | 5,064 | 0 | 358 | 3.0 | $0.0011 | $0.0037 | $0.01 |
| compaction | 567 | 0 | 475 | 0.0 | $0.0005 | $0.0037 | $0.01 |
| full | 6,877 | 0 | 446 | 3.0 | $0.0012 | $0.0037 | $0.01 |

## Floor: no arm searches. Total **$0.04**

| Arm | Reader input tokens | Summarizer input tokens | Packet or context tokens | Searches | Arm cost / question | Judge cost / question | Total cost, judge included |
| --- | --- | --- | --- | --- | --- | --- | --- |
| packet | 705 | 0 | 358 | 0.0 | $0.0005 | $0.0037 | $0.01 |
| compaction | 567 | 0 | 475 | 0.0 | $0.0005 | $0.0037 | $0.01 |
| full | 617 | 0 | 446 | 0.0 | $0.0005 | $0.0037 | $0.01 |
