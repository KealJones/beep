# Cost estimate: 3 real-chat (hand, each chat padded with filler to 250,000 tokens) questions × 1 run(s), claude profile

Reader claude-haiku-5-5, judge claude-opus-5-5. Token counts are estimates (about 3.5 characters per token). A real run lands between the two tables: readers search when they need to, not always or never. The --max-cost check uses the ceiling. Cost caveats: Haiku 5.5 bills prompts over 100K tokens at 5x, which every full-history call crosses; prompt caching isn't modeled, though in a long chat a cached history costs about a tenth; each question pays for its own compaction summaries, which a real chat spreads over many turns.

## Ceiling: every arm that can search uses every search it's allowed. Total **$1.36**

| Arm | Reader input tokens | Summarizer input tokens | Packet or context tokens | Searches | Arm cost / question | Judge cost / question | Total cost, judge included |
| --- | --- | --- | --- | --- | --- | --- | --- |
| packet | 5,123 | 0 | 422 | 3.0 | $0.0011 | $0.0037 | $0.01 |
| compaction | 17,520 | 286,459 | 17,432 | 0.0 | $0.1755 | $0.0037 | $0.36 |
| full | 644,134 | 0 | 159,344 | 3.0 | $0.3248 | $0.0037 | $0.99 |

## Floor: no arm searches. Total **$0.63**

| Arm | Reader input tokens | Summarizer input tokens | Packet or context tokens | Searches | Arm cost / question | Judge cost / question | Total cost, judge included |
| --- | --- | --- | --- | --- | --- | --- | --- |
| packet | 766 | 0 | 422 | 0.0 | $0.0005 | $0.0037 | $0.01 |
| compaction | 17,520 | 286,459 | 17,432 | 0.0 | $0.1755 | $0.0037 | $0.36 |
| full | 159,648 | 0 | 159,344 | 0.0 | $0.0818 | $0.0037 | $0.26 |
