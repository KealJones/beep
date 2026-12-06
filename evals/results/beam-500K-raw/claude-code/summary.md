# BEAM, Claude Code arms

Scores are BEAM's rubric (each item 1, 0.5 or 0, averaged per question). Costs are list prices for the tokens Claude Code reported, cache reads and writes included; nothing here was billed per token. Each arm's ingest is its own (cc-search's has the search tool from the start). Cost per correct answer is ingest plus questions over the summed score.

| Arm | Questions | Mean score | Errors | Ingest cost | Question cost | Total | Per correct answer | Compactions in ingest (max per conversation, summed) | Judge cost |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| cc-autocompact | 100 | 63.1% | 0 | $35.61 | $46.94 | $82.55 | $1.308 | 8 | $5.11 |
| cc-automemory | 100 | 74.1% | 0 | $40.47 | $12.55 | $53.02 | $0.716 | 5 | $4.73 |
| cc-search | 100 | 71.8% | 0 | $35.52 | $15.10 | $50.62 | $0.705 | 8 | $4.81 |
