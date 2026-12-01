# Cost estimate: 50 LongMemEval_S dev questions × 1 run(s), claude profile

Reader claude-haiku-5-5, judge claude-opus-5-5. Token counts are estimates (about 3.5 characters per token). A real run lands between the two tables: readers search when they need to, not always or never. The --max-cost check uses the ceiling. Cost caveats: Haiku 5.5 bills prompts over 100K tokens at 5x, which every full-history call crosses; prompt caching isn't modeled, though in a long chat a cached history costs about a tenth; each question pays for its own compaction summaries, which a real chat spreads over many turns.

## Ceiling: every arm that can search uses every search it's allowed. Total **$21.38**

| Arm | Reader input tokens | Summarizer input tokens | Packet or context tokens | Searches | Arm cost / question | Judge cost / question | Total cost, judge included |
| --- | --- | --- | --- | --- | --- | --- | --- |
| full | 593,675 | 0 | 141,475 | 3.0 | $0.2996 | $0.0039 | $15.17 |
| compaction | 24,790 | 302,848 | 24,602 | 0.0 | $0.0892 | $0.0039 | $4.66 |
| compaction-search | 120,070 | 302,848 | 24,615 | 3.0 | $0.0989 | $0.0039 | $0.82 |
| packet | 35,342 | 0 | 3,436 | 3.0 | $0.0041 | $0.0039 | $0.40 |
| bare | 21,379 | 0 | 34 | 3.0 | $0.0027 | $0.0039 | $0.33 |

## Floor: no arm searches. Total **$9.32**

| Arm | Reader input tokens | Summarizer input tokens | Packet or context tokens | Searches | Arm cost / question | Judge cost / question | Total cost, judge included |
| --- | --- | --- | --- | --- | --- | --- | --- |
| full | 143,278 | 0 | 141,475 | 0.0 | $0.0736 | $0.0039 | $3.88 |
| compaction | 24,790 | 302,848 | 24,602 | 0.0 | $0.0892 | $0.0039 | $4.66 |
| compaction-search | 24,877 | 302,848 | 24,615 | 0.0 | $0.0892 | $0.0039 | $0.34 |
| packet | 3,710 | 0 | 3,436 | 0.0 | $0.0008 | $0.0039 | $0.23 |
| bare | 205 | 0 | 34 | 0.0 | $0.0004 | $0.0039 | $0.22 |
