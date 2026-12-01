# Cost estimate: 50 LongMemEval_S dev questions × 1 run(s), small-local profile

Reader claude-haiku-5-5, judge claude-opus-5-5. Token counts are estimates (about 3.5 characters per token). A real run lands between the two tables: readers search when they need to, not always or never. The --max-cost check uses the ceiling. Cost caveats: Haiku 5.5 bills prompts over 100K tokens at 5x, which every full-history call crosses; prompt caching isn't modeled, though in a long chat a cached history costs about a tenth; each question pays for its own compaction summaries, which a real chat spreads over many turns.

## Ceiling: every arm that can search uses every search it's allowed. Total **$12.47**

| Arm | Reader input tokens | Summarizer input tokens | Packet or context tokens | Searches | Arm cost / question | Judge cost / question | Total cost, judge included |
| --- | --- | --- | --- | --- | --- | --- | --- |
| full | 287,903 | 0 | 141,475 | 1.0 | $0.1462 | $0.0039 | $7.50 |
| compaction | 1,637 | 215,092 | 1,538 | 0.0 | $0.0813 | $0.0039 | $4.26 |
| compaction-search | 4,795 | 215,092 | 1,551 | 1.0 | $0.0816 | $0.0039 | $0.24 |
| packet | 4,575 | 0 | 1,371 | 1.0 | $0.0009 | $0.0039 | $0.24 |
| bare | 1,755 | 0 | 34 | 1.0 | $0.0006 | $0.0039 | $0.23 |

## Floor: no arm searches. Total **$8.80**

| Arm | Reader input tokens | Summarizer input tokens | Packet or context tokens | Searches | Arm cost / question | Judge cost / question | Total cost, judge included |
| --- | --- | --- | --- | --- | --- | --- | --- |
| full | 143,278 | 0 | 141,475 | 0.0 | $0.0736 | $0.0039 | $3.88 |
| compaction | 1,637 | 215,092 | 1,538 | 0.0 | $0.0813 | $0.0039 | $4.26 |
| compaction-search | 1,724 | 215,092 | 1,551 | 0.0 | $0.0813 | $0.0039 | $0.22 |
| packet | 1,623 | 0 | 1,371 | 0.0 | $0.0006 | $0.0039 | $0.22 |
| bare | 205 | 0 | 34 | 0.0 | $0.0004 | $0.0039 | $0.22 |
