# Packet recall: LongMemEval_S dev slice

47 answerable questions of the 50-question dev slice (3 abstention questions have no evidence to find). Full history averages 139,804 tokens per question. Builder: BM25 search, size-based segments, and a static-embedder veto on the units the gate keeps (embedModel in each profile). No model calls. "All evidence in packet" means every labeled evidence turn is in it.

These are tuning numbers, not results: the segment cap and the cutoff were picked on this same slice, so they flatter the builder. With 47 questions, one question moves "All evidence in packet" by 2.1%. Intervals are 95% bootstraps over questions. Two limits: an evidence chat with no labeled turn isn't counted, and recall leaves out what a reader would find by searching.

## Each profile at its own settings

| Profile | Budget ceiling | Evidence chats found | Evidence turns found | All evidence in packet | 95% interval | Mean packet tokens | Largest packet |
| --- | --- | --- | --- | --- | --- | --- | --- |
| claude | 8,000 | 93.8% | 88.7% | 83.0% | 72.3% to 93.6% | 4,034 | 7,985 |
| claude: pointers as found | | | 89.7% | 85.1% | | | |
| claude: readable (pointers open in 3 searches) | | | | 85.1% | | | |
| claude: plain BM25 top-k | 8,000 | 93.0% | 85.1% | 76.6% | 63.8% to 87.2% | 7,883 | 8,000 |
| small-local | 2,500 | 79.6% | 73.6% | 68.1% | 55.3% to 80.9% | 1,510 | 2,495 |
| small-local: plain BM25 top-k | 2,500 | 85.9% | 72.5% | 59.6% | 44.7% to 72.3% | 2,475 | 2,499 |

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
| claude | 200,000 | 6,720 | 10,873 | 7,680 | 12,212 | 50 of 50 |
| small-local | 6,000 | 4,005 | 5,056 | 4,333 | 5,570 | 44 of 50 |

## Recall against packet size

![Recall against packet size](longmemeval-s-dev50-recall.svg)

### claude (segment cap 400, cutoff 0.3)

| Budget ceiling | Fixed: all evidence | Fixed: mean tokens | Adaptive: all evidence | Adaptive: mean tokens |
| --- | --- | --- | --- | --- |
| 1,000 | 53.2% | 931 | 55.3% | 921 |
| 1,500 | 55.3% | 1,387 | 59.6% | 1,355 |
| 2,000 | 68.1% | 1,779 | 70.2% | 1,736 |
| 2,500 | 68.1% | 2,146 | 70.2% | 2,041 |
| 3,000 | 72.3% | 2,507 | 74.5% | 2,355 |
| 4,000 | 78.7% | 3,173 | 80.9% | 2,868 |
| 6,000 | 78.7% | 4,414 | 80.9% | 3,621 |
| 8,000 | 80.9% | 5,557 | 83.0% | 4,034 |

Smallest ceiling within 2 points of its own 8K score: fixed 8,000, adaptive 8,000.

### small-local (segment cap 400, cutoff 0.3)

| Budget ceiling | Fixed: all evidence | Fixed: mean tokens | Adaptive: all evidence | Adaptive: mean tokens |
| --- | --- | --- | --- | --- |
| 1,000 | 51.1% | 774 | 51.1% | 755 |
| 1,500 | 53.2% | 1,088 | 53.2% | 1,077 |
| 2,000 | 61.7% | 1,344 | 63.8% | 1,313 |
| 2,500 | 66.0% | 1,559 | 68.1% | 1,510 |
| 3,000 | 66.0% | 1,755 | 68.1% | 1,675 |
| 4,000 | 68.1% | 2,077 | 68.1% | 1,918 |
| 6,000 | 68.1% | 2,414 | 68.1% | 2,085 |
| 8,000 | 68.1% | 2,570 | 68.1% | 2,085 |

Smallest ceiling within 2 points of its own 8K score: fixed 4,000, adaptive 2,500.

## By question type

### claude

| Type | Questions | Evidence turns found | All evidence in packet | Mean packet tokens |
| --- | --- | --- | --- | --- |
| knowledge-update | 8 | 93.8% | 87.5% | 4,189 |
| multi-session | 11 | 81.8% | 72.7% | 1,637 |
| single-session-assistant | 6 | 100.0% | 100.0% | 3,300 |
| single-session-preference | 3 | 83.3% | 66.7% | 6,072 |
| single-session-user | 6 | 100.0% | 100.0% | 4,184 |
| temporal-reasoning | 13 | 82.1% | 76.9% | 5,768 |

### small-local

| Type | Questions | Evidence turns found | All evidence in packet | Mean packet tokens |
| --- | --- | --- | --- | --- |
| knowledge-update | 8 | 87.5% | 87.5% | 1,584 |
| multi-session | 11 | 64.4% | 45.5% | 888 |
| single-session-assistant | 6 | 100.0% | 100.0% | 2,130 |
| single-session-preference | 3 | 16.7% | 0.0% | 1,274 |
| single-session-user | 6 | 100.0% | 100.0% | 1,853 |
| temporal-reasoning | 13 | 61.5% | 61.5% | 1,602 |
