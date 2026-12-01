# Cost estimate: 50 LongMemEval_S dev questions × 1 run(s), claude profile

Reader claude-haiku-5-5, judge claude-opus-5-5. Token counts are estimates (about 3.5 characters per token). A real run lands between the two tables: readers search when they need to, not always or never. The --max-cost check uses the ceiling. Cost caveats: Haiku 5.5 bills prompts over 100K tokens at 5x, which every full-history call crosses; prompt caching isn't modeled, though in a long chat a cached history costs about a tenth; each question pays for its own compaction summaries, which a real chat spreads over many turns.

## Ceiling: every arm that can search uses every search it's allowed. Total **$20.84**

| Arm | Reader input tokens | Summarizer input tokens | Packet or context tokens | Searches | Arm cost / question | Judge cost / question | Total cost, judge included |
| --- | --- | --- | --- | --- | --- | --- | --- |
| full | 581,729 | 0 | 141,475 | 3.0 | $0.2936 | $0.0039 | $14.88 |
| compaction | 24,830 | 302,848 | 24,602 | 0.0 | $0.0892 | $0.0039 | $4.66 |
| compaction-search | 108,124 | 302,848 | 24,615 | 3.0 | $0.0977 | $0.0039 | $0.76 |
| packet | 11,853 | 0 | 924 | 3.0 | $0.0017 | $0.0039 | $0.28 |
| bare | 8,824 | 0 | 34 | 3.0 | $0.0014 | $0.0039 | $0.27 |

## Floor: no arm searches. Total **$9.31**

| Arm | Reader input tokens | Summarizer input tokens | Packet or context tokens | Searches | Arm cost / question | Judge cost / question | Total cost, judge included |
| --- | --- | --- | --- | --- | --- | --- | --- |
| full | 143,753 | 0 | 141,475 | 0.0 | $0.0739 | $0.0039 | $3.89 |
| compaction | 24,830 | 302,848 | 24,602 | 0.0 | $0.0892 | $0.0039 | $4.66 |
| compaction-search | 25,352 | 302,848 | 24,615 | 0.0 | $0.0893 | $0.0039 | $0.34 |
| packet | 1,646 | 0 | 924 | 0.0 | $0.0006 | $0.0039 | $0.22 |
| bare | 679 | 0 | 34 | 0.0 | $0.0005 | $0.0039 | $0.22 |
