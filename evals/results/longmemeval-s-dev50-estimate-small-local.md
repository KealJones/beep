# Cost estimate: 50 LongMemEval_S dev questions × 1 run(s), small-local profile

Reader claude-haiku-5-5, judge claude-opus-5-5. Token counts are estimates (about 3.5 characters per token). A real run lands between the two tables: readers search when they need to, not always or never. The --max-cost check uses the ceiling. Cost caveats: Haiku 5.5 bills prompts over 100K tokens at 5x, which every full-history call crosses; prompt caching isn't modeled, though in a long chat a cached history costs about a tenth; each question pays for its own compaction summaries, which a real chat spreads over many turns.

## Ceiling: every arm that can search uses every search it's allowed. Total **$12.46**

| Arm | Reader input tokens | Summarizer input tokens | Packet or context tokens | Searches | Arm cost / question | Judge cost / question | Total cost, judge included |
| --- | --- | --- | --- | --- | --- | --- | --- |
| full | 288,057 | 0 | 141,475 | 1.0 | $0.1463 | $0.0039 | $7.51 |
| compaction | 1,676 | 215,092 | 1,538 | 0.0 | $0.0813 | $0.0039 | $4.26 |
| compaction-search | 4,904 | 215,092 | 1,551 | 1.0 | $0.0816 | $0.0039 | $0.24 |
| packet | 2,647 | 0 | 421 | 1.0 | $0.0007 | $0.0039 | $0.23 |
| bare | 1,800 | 0 | 34 | 1.0 | $0.0006 | $0.0039 | $0.23 |

## Floor: no arm searches. Total **$8.81**

| Arm | Reader input tokens | Summarizer input tokens | Packet or context tokens | Searches | Arm cost / question | Judge cost / question | Total cost, judge included |
| --- | --- | --- | --- | --- | --- | --- | --- |
| full | 143,753 | 0 | 141,475 | 0.0 | $0.0739 | $0.0039 | $3.89 |
| compaction | 1,676 | 215,092 | 1,538 | 0.0 | $0.0813 | $0.0039 | $4.26 |
| compaction-search | 2,199 | 215,092 | 1,551 | 0.0 | $0.0813 | $0.0039 | $0.23 |
| packet | 1,138 | 0 | 421 | 0.0 | $0.0005 | $0.0039 | $0.22 |
| bare | 679 | 0 | 34 | 0.0 | $0.0005 | $0.0039 | $0.22 |
