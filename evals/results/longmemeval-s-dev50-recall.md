# Packet recall: LongMemEval_S dev slice

47 answerable questions of the 50-question dev slice (3 abstention questions have no evidence to find). Full history averages 139,782 tokens per question. Builder: BM25 search, size-based segments, and a static-embedder veto on the units the gate keeps (embedModel in each profile). No model calls. "All evidence in packet" means every labeled evidence turn is in it.

These are tuning numbers, not results: the segment cap and the cutoff were picked on this same slice, so they flatter the builder. With 47 questions, one question moves "All evidence in packet" by 2.1%. Intervals are 95% bootstraps over questions. Two limits: an evidence chat with no labeled turn isn't counted, and recall leaves out what a reader would find by searching.

## Each profile at its own settings

| Profile | Budget ceiling | Evidence chats found | Evidence turns found | All evidence in packet | 95% interval | Mean packet tokens | Largest packet |
| --- | --- | --- | --- | --- | --- | --- | --- |
| claude | 8,000 | 93.8% | 88.7% | 83.0% | 72.3% to 93.6% | 4,036 | 7,973 |
| claude: pointers as found | | | 89.7% | 85.1% | | | |
| claude: readable (pointers open in 3 searches) | | | | 85.1% | | | |
| claude: plain BM25 top-k | 8,000 | 93.0% | 85.1% | 76.6% | 63.8% to 87.2% | 7,886 | 8,000 |
| small-local | 2,500 | 79.6% | 73.6% | 68.1% | 55.3% to 80.9% | 1,505 | 2,492 |
| small-local: plain BM25 top-k | 2,500 | 85.9% | 72.5% | 59.6% | 44.7% to 72.3% | 2,476 | 2,499 |

Packet against plain BM25 top-k on the same questions:

| Profile | All-evidence difference | 95% interval | Questions only the packet gets whole | Questions only BM25 gets whole |
| --- | --- | --- | --- | --- |
| claude | +6.4 | +0.0 to +14.9 | 3 | 0 |
| small-local | +8.5 | -4.3 to +23.4 | 8 | 4 |

Plain BM25 top-k is the baseline: the same units ranked by BM25 over all words and filled to the same ceiling, with nothing else. It also shows what ranking by the user's words adds, which suits LongMemEval, where 95% of the dev slice's evidence turns are user turns, and may not carry over to real chats.

## What the reader takes in per question

System prompt, tool definitions, packet and question; then the same plus one search result. Room for the answer is kept out of the window.

| Profile | Context window | First call, mean | First call, largest | With one lookup, mean | With one lookup, largest | Fits with room to answer |
| --- | --- | --- | --- | --- | --- | --- |
| claude | 200,000 | 6,604 | 10,747 | 7,565 | 12,083 | 50 of 50 |
| small-local | 6,000 | 3,884 | 4,948 | 4,212 | 5,462 | 49 of 50 |

## Recall against packet size

![Recall against packet size](longmemeval-s-dev50-recall.svg)

### claude (segment cap 400, cutoff 0.3)

| Budget ceiling | Fixed: all evidence | Fixed: mean tokens | Adaptive: all evidence | Adaptive: mean tokens |
| --- | --- | --- | --- | --- |
| 1,000 | 51.1% | 936 | 53.2% | 921 |
| 1,500 | 55.3% | 1,379 | 57.4% | 1,349 |
| 2,000 | 68.1% | 1,772 | 70.2% | 1,724 |
| 2,500 | 68.1% | 2,140 | 70.2% | 2,031 |
| 3,000 | 70.2% | 2,499 | 72.3% | 2,346 |
| 4,000 | 76.6% | 3,170 | 78.7% | 2,859 |
| 6,000 | 78.7% | 4,404 | 80.9% | 3,608 |
| 8,000 | 80.9% | 5,550 | 83.0% | 4,036 |

Smallest ceiling within 2 points of its own 8K score: fixed 8,000, adaptive 8,000.

### small-local (segment cap 400, cutoff 0.3)

| Budget ceiling | Fixed: all evidence | Fixed: mean tokens | Adaptive: all evidence | Adaptive: mean tokens |
| --- | --- | --- | --- | --- |
| 1,000 | 51.1% | 773 | 51.1% | 754 |
| 1,500 | 55.3% | 1,088 | 55.3% | 1,076 |
| 2,000 | 61.7% | 1,342 | 63.8% | 1,311 |
| 2,500 | 66.0% | 1,558 | 68.1% | 1,505 |
| 3,000 | 66.0% | 1,753 | 68.1% | 1,672 |
| 4,000 | 68.1% | 2,083 | 68.1% | 1,925 |
| 6,000 | 68.1% | 2,426 | 68.1% | 2,092 |
| 8,000 | 68.1% | 2,582 | 68.1% | 2,092 |

Smallest ceiling within 2 points of its own 8K score: fixed 4,000, adaptive 2,500.

## By question type

### claude

| Type | Questions | Evidence turns found | All evidence in packet | Mean packet tokens |
| --- | --- | --- | --- | --- |
| knowledge-update | 8 | 93.8% | 87.5% | 4,151 |
| multi-session | 11 | 81.8% | 72.7% | 1,631 |
| single-session-assistant | 6 | 100.0% | 100.0% | 3,296 |
| single-session-preference | 3 | 83.3% | 66.7% | 6,069 |
| single-session-user | 6 | 100.0% | 100.0% | 4,165 |
| temporal-reasoning | 13 | 82.1% | 76.9% | 5,812 |

### small-local

| Type | Questions | Evidence turns found | All evidence in packet | Mean packet tokens |
| --- | --- | --- | --- | --- |
| knowledge-update | 8 | 87.5% | 87.5% | 1,579 |
| multi-session | 11 | 64.4% | 45.5% | 881 |
| single-session-assistant | 6 | 100.0% | 100.0% | 2,131 |
| single-session-preference | 3 | 16.7% | 0.0% | 1,276 |
| single-session-user | 6 | 100.0% | 100.0% | 1,854 |
| temporal-reasoning | 13 | 61.5% | 61.5% | 1,589 |
