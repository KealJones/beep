# Packet recall: LongMemEval_S dev slice

47 answerable questions of the 50-question dev slice (3 abstention questions have no evidence to find). Full history averages 139,782 tokens per question. Builder: BM25 search, size-based segments, and a static-embedder veto on the units the gate keeps (embedModel in each profile). No model calls. "All evidence in packet" means every labeled evidence turn is in it. Every row scores what the packet arm sends (core's messagePrompt): in tools mode, the head plus the prefetched search_history call, and its tokens are that text's.

These are tuning numbers, not results: the segment cap and the cutoff were picked on this same slice, so they flatter the builder. With 47 questions, one question moves "All evidence in packet" by 2.1%. Intervals are 95% bootstraps over questions. Two limits: an evidence chat with no labeled turn isn't counted, and recall leaves out what a reader would find by searching.

## Each profile at its own settings

| Profile | Budget ceiling | Evidence chats found | Evidence turns found | All evidence in packet | 95% interval | Mean packet tokens | Largest packet |
| --- | --- | --- | --- | --- | --- | --- | --- |
| claude (block, as sent) | 8,000 | 92.1% | 86.5% | 78.7% | 66.0% to 89.4% | 3,812 | 7,980 |
| claude: tools (packet-tools ablation) | 8,000 | 92.1% | 86.5% | 78.7% | 66.0% to 89.4% | 3,903 | 8,083 |
| claude: pointers as found | | | 87.6% | 80.9% | | | |
| claude: readable (pointers open in 3 searches) | | | | 80.9% | | | |
| claude: plain BM25 top-k | 8,000 | 93.0% | 85.1% | 76.6% | 63.8% to 87.2% | 7,886 | 8,000 |
| small-local (block, as sent) | 2,500 | 77.8% | 72.2% | 66.0% | 53.2% to 78.7% | 1,356 | 2,482 |
| small-local: tools (packet-tools ablation) | 2,500 | 77.8% | 72.2% | 66.0% | 53.2% to 78.7% | 1,447 | 2,574 |
| small-local: plain BM25 top-k | 2,500 | 85.9% | 72.5% | 59.6% | 44.7% to 72.3% | 2,476 | 2,499 |

Packet against plain BM25 top-k on the same questions:

| Profile | All-evidence difference | 95% interval | Questions only the packet gets whole | Questions only BM25 gets whole |
| --- | --- | --- | --- | --- |
| claude | +2.1 | +0.0 to +6.4 | 1 | 0 |
| small-local | +6.4 | -6.4 to +19.1 | 7 | 4 |

Plain BM25 top-k is the baseline: the same units ranked by BM25 over all words and filled to the same ceiling, with nothing else. It also shows what ranking by the user's words adds, which suits LongMemEval, where 95% of the dev slice's evidence turns are user turns, and may not carry over to real chats.

## What the reader takes in per question

System prompt, tool definitions, packet (in tools mode, the head plus the prefetched search_history call) and question; then the same plus one lookup round of the reader's own for the question: the larger of a search_history call and a recall. Every search_history call is the builder's retrieval within the turn's packet budget, so one search costs about what the packet's retrieval does. Room for the answer is kept out of the window.

| Profile | Context window | First call, mean | First call, largest | One lookup, mean | One lookup, largest | With one lookup, mean | With one lookup, largest | Fits with room to answer |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| claude | 200,000 | 6,136 | 10,515 | 5,331 | 8,069 | 11,467 | 18,584 | 50 of 50 |
| small-local | 6,000 | 3,488 | 4,682 | 1,272 | 2,485 | 4,760 | 7,167 | 30 of 50 |

## Recall against packet size

![Recall against packet size](longmemeval-s-dev50-recall.svg)

### claude (segment cap 400, cutoff 0.3)

| Budget ceiling | Fixed: all evidence | Fixed: mean tokens | Adaptive: all evidence | Adaptive: mean tokens |
| --- | --- | --- | --- | --- |
| 1,000 | 46.8% | 916 | 46.8% | 891 |
| 1,500 | 57.4% | 1,318 | 59.6% | 1,269 |
| 2,000 | 70.2% | 1,702 | 72.3% | 1,613 |
| 2,500 | 70.2% | 2,066 | 72.3% | 1,938 |
| 3,000 | 70.2% | 2,440 | 72.3% | 2,236 |
| 4,000 | 74.5% | 3,069 | 76.6% | 2,733 |
| 6,000 | 74.5% | 4,288 | 76.6% | 3,422 |
| 8,000 | 76.6% | 5,423 | 78.7% | 3,812 |

Smallest ceiling within 2 points of its own 8K score: fixed 8,000, adaptive 8,000.

### small-local (segment cap 400, cutoff 0.3)

| Budget ceiling | Fixed: all evidence | Fixed: mean tokens | Adaptive: all evidence | Adaptive: mean tokens |
| --- | --- | --- | --- | --- |
| 1,000 | 46.8% | 696 | 46.8% | 672 |
| 1,500 | 55.3% | 979 | 55.3% | 958 |
| 2,000 | 61.7% | 1,214 | 63.8% | 1,174 |
| 2,500 | 63.8% | 1,420 | 66.0% | 1,356 |
| 3,000 | 63.8% | 1,611 | 66.0% | 1,502 |
| 4,000 | 66.0% | 1,901 | 66.0% | 1,720 |
| 6,000 | 66.0% | 2,215 | 66.0% | 1,848 |
| 8,000 | 66.0% | 2,356 | 66.0% | 1,848 |

Smallest ceiling within 2 points of its own 8K score: fixed 4,000, adaptive 2,500.

## By question type

### claude

| Type | Questions | Evidence turns found | All evidence in packet | Mean packet tokens |
| --- | --- | --- | --- | --- |
| knowledge-update | 8 | 93.8% | 87.5% | 3,861 |
| multi-session | 11 | 72.7% | 54.5% | 1,403 |
| single-session-assistant | 6 | 100.0% | 100.0% | 3,020 |
| single-session-preference | 3 | 83.3% | 66.7% | 5,854 |
| single-session-user | 6 | 100.0% | 100.0% | 4,092 |
| temporal-reasoning | 13 | 82.1% | 76.9% | 5,586 |

### small-local

| Type | Questions | Evidence turns found | All evidence in packet | Mean packet tokens |
| --- | --- | --- | --- | --- |
| knowledge-update | 8 | 87.5% | 87.5% | 1,360 |
| multi-session | 11 | 58.3% | 36.4% | 592 |
| single-session-assistant | 6 | 100.0% | 100.0% | 2,018 |
| single-session-preference | 3 | 16.7% | 0.0% | 977 |
| single-session-user | 6 | 100.0% | 100.0% | 1,843 |
| temporal-reasoning | 13 | 61.5% | 61.5% | 1,559 |
