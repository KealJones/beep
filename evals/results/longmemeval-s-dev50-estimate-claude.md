# Cost estimate: 50 LongMemEval_S dev questions × 1 run(s), claude profile

Reader claude-haiku-5-5, judge claude-opus-5-5. Token counts are estimates (about 3.5 characters per token). A real run lands between the two tables: readers search when they need to, not always or never. The --max-cost check uses the ceiling. Cost caveats: Haiku 5.5 bills prompts over 100K tokens at 5x, which every full-history call crosses; prompt caching isn't modeled, though in a long chat a cached history costs about a tenth; each question pays for its own compaction summaries, which a real chat spreads over many turns.

## Ceiling: every arm that can search uses every search it's allowed. Total **$20.76**

| Arm | Reader input tokens | Summarizer input tokens | Packet or context tokens | Searches | Arm cost / question | Judge cost / question | Total cost, judge included |
| --- | --- | --- | --- | --- | --- | --- | --- |
| full | 579,817 | 0 | 141,475 | 3.0 | $0.2927 | $0.0039 | $14.83 |
| compaction | 24,787 | 302,848 | 24,602 | 0.0 | $0.0892 | $0.0039 | $4.66 |
| compaction-search | 106,212 | 302,848 | 24,615 | 3.0 | $0.0975 | $0.0039 | $0.75 |
| packet | 9,941 | 0 | 924 | 3.0 | $0.0015 | $0.0039 | $0.27 |
| bare | 6,912 | 0 | 34 | 3.0 | $0.0012 | $0.0039 | $0.26 |

## Floor: no arm searches. Total **$9.31**

| Arm | Reader input tokens | Summarizer input tokens | Packet or context tokens | Searches | Arm cost / question | Judge cost / question | Total cost, judge included |
| --- | --- | --- | --- | --- | --- | --- | --- |
| full | 143,275 | 0 | 141,475 | 0.0 | $0.0736 | $0.0039 | $3.88 |
| compaction | 24,787 | 302,848 | 24,602 | 0.0 | $0.0892 | $0.0039 | $4.66 |
| compaction-search | 24,874 | 302,848 | 24,615 | 0.0 | $0.0892 | $0.0039 | $0.34 |
| packet | 1,168 | 0 | 924 | 0.0 | $0.0005 | $0.0039 | $0.22 |
| bare | 201 | 0 | 34 | 0.0 | $0.0004 | $0.0039 | $0.22 |
