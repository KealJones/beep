# LoCoMo, all 10 conversations as one history: Beep vs Opus compaction (Claude Opus 5.5)

All ten LoCoMo conversations are merged into one history (`--set locomo-all`): 272 sessions in date order, about 244K tokens, photo captions included. Three conversations have a John, so the ones in conv-43 and conv-47 were renamed to Liam and Noah, in the turns, questions and answers. The same fixed spread of 100 of the 1,540 questions went to both methods.

- **Beep packet:** the claude profile as it ships, Opus 5.5 reading through the API. Run [46901090868](https://github.com/KealJones/beep/actions/runs/46901090868).
- **Compaction:** the eval's classic baseline. Opus 5.5 folds the transcript into a running summary every time it passes 30K tokens (12 folds here). The reader then gets the summary plus the recent chats, with no search. This arm ran on Claude-plan subagents through the eval's subagent backend: the prompts are byte for byte what an API run sends, but each subagent also reads its own system prompt. Its costs below are computed from its token counts at list price.

Both arms are graded with the same lenient rubric. Beep's grader was Opus 5.5 through the API; compaction's was Opus 5.5 subagents. While the compaction subagents worked, every file holding the gold answers was moved out of their reach.

| | Beep packet | Opus compaction |
| --- | --- | --- |
| Accuracy (100 questions) | **92%** (87–97) | 61% (52–71) |
| Single-hop | 46/47 | 26/47 |
| Multi-hop | 18/20 | 14/20 |
| Temporal | 21/24 | 16/24 |
| Open-domain | 7/9 | 5/9 |
| Questions naming John, Jon, Liam or Noah | 33/39 | 19/39 |
| Right only in this arm | 36 | 5 |
| Reader input tokens / question | 15,190 | 15,667 |
| Tool calls / question | 0.27 (84 with none) | 0 |
| Cost / question | $0.068, measured | $0.065 for the reader, plus a one-time $3.70 to compact (356K tokens in, 113K out) |
| Cost / correct answer, 100 questions | **$0.073** | $0.167 |

Plain full context wasn't run. The 244K-token history fits Opus 5.5's 1M window. Read uncached, it would cost about $0.98 per question at list price, roughly 15 times the packet. Cached, it would cost about $0.05, but only while the cache is warm.
