# Cost estimate: 50 LongMemEval_S dev questions × 1 run(s), small-local profile

Reader claude-haiku-5-5, judge claude-opus-5-5. Token counts are estimates (about 3.5 characters per token). A real run lands between the two tables: readers search when they need to, not always or never. The --max-cost check uses the ceiling. Cost caveats: Haiku 5.5 bills prompts over 100K tokens at 5x, which every full-history call crosses; prompt caching isn't modeled, though in a long chat a cached history costs about a tenth; each question pays for its own compaction summaries, which a real chat spreads over many turns.

## Ceiling: every arm that can search uses every search it's allowed. Total **$12.43**

| Arm | Reader input tokens | Summarizer input tokens | Packet or context tokens | Searches | Arm cost / question | Judge cost / question | Total cost, judge included |
| --- | --- | --- | --- | --- | --- | --- | --- |
| full | 287,101 | 0 | 141,475 | 1.0 | $0.1458 | $0.0039 | $7.48 |
| compaction | 1,633 | 215,092 | 1,538 | 0.0 | $0.0813 | $0.0039 | $4.26 |
| compaction-search | 3,948 | 215,092 | 1,551 | 1.0 | $0.0816 | $0.0039 | $0.24 |
| packet | 1,691 | 0 | 421 | 1.0 | $0.0006 | $0.0039 | $0.23 |
| bare | 844 | 0 | 34 | 1.0 | $0.0005 | $0.0039 | $0.22 |

## Floor: no arm searches. Total **$8.79**

| Arm | Reader input tokens | Summarizer input tokens | Packet or context tokens | Searches | Arm cost / question | Judge cost / question | Total cost, judge included |
| --- | --- | --- | --- | --- | --- | --- | --- |
| full | 143,275 | 0 | 141,475 | 0.0 | $0.0736 | $0.0039 | $3.88 |
| compaction | 1,633 | 215,092 | 1,538 | 0.0 | $0.0813 | $0.0039 | $4.26 |
| compaction-search | 1,721 | 215,092 | 1,551 | 0.0 | $0.0813 | $0.0039 | $0.22 |
| packet | 660 | 0 | 421 | 0.0 | $0.0005 | $0.0039 | $0.22 |
| bare | 201 | 0 | 34 | 0.0 | $0.0004 | $0.0039 | $0.22 |
