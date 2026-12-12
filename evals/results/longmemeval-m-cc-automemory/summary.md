# BEAM, Claude Code arms

Scores are BEAM's rubric (each item 1, 0.5 or 0, averaged per question). Costs are list prices for the tokens Claude Code reported, cache reads and writes included; nothing here was billed per token. Each arm's ingest is its own (cc-search's has the search tool from the start). Cost per correct answer is ingest plus questions over the summed score.

| Arm | Questions | Mean score | Errors | Ingest cost | Question cost | Total | Per correct answer | Compactions in ingest (max per conversation, summed) | Judge cost |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| cc-automemory | 1 | 100.0% | 0 | $52.36 | $0.07 | $52.43 | $52.432 | 2 | $0.02 |

## Notes, December 12, 2026

One LongMemEval_M dev question, 8e91e7d9 ("What is the total number of siblings I have?", answer 4), picked because the shipped claude packet has none of its evidence on _M (`packet-misses-m-dev.json` lists all 14 of the 47 dev questions where the packet misses evidence, from core's recall check). Run with `--split longmemeval --data <_M dev cut> --conversations 8e91e7d9 --arms cc-automemory`, Claude Code 2.1.346, Opus 5.5 reading and judging.

- 479 chats fed one at a time, about 2.7 seconds each. Compacted twice: at chat 215 (809K tokens down to 33K) and chat 415 (812K down to 32K). The evidence is in chats 341 and 435, so one came through a compaction summary and one was still raw.
- Auto memory wrote nothing: zero tool calls in 479 chats, though its instructions were in the prompt. Each chat arrives as a pasted transcript ending in "acknowledge it in one short sentence", which probably doesn't read as something to save. So this arm ran as compaction only.
- It answered right: "4 siblings: three sisters and one brother", with no searches. $52.36 at list prices to read the history in, $0.07 for the question.

`ingest-8e91e7d9.jsonl` has every chat's usage and reply; `ingested-8e91e7d9.json` the totals.
