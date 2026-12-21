# LongMemEval_S dev, Opus 5.5: the packet with search working, with and without the counting note

December 12, 2026. Same setup as [the whole-history run](../longmemeval-s-dev50-opus-full-vs-packet/summary.md) (50 dev questions, Opus 5.5 reading and judging through `claude -p`, tools on), now with the backend fix that keeps the model's native tool calls (PR #113). Two packet arms, one run each:

- **main + fix:** the packet as shipped (main 3079aae plus the fix)
- **note + fix:** plus the counting-question note (branch tally-search-note)

| Arm | Correct | Searches | Mean reader input tokens |
| --- | ---: | ---: | ---: |
| Whole history pasted in (earlier run) | 48 / 50 (96%) | 0 | about 1M as Claude Code counts it (#111) |
| Packet, search turned away (earlier run) | 43 / 50 (86%) | 1 | |
| Packet, main + fix | 43 / 50 (86%), 95% interval 76 to 94% | 8 | 27,926 |
| Packet, note + fix | **47 / 50 (94%)**, 95% interval 88 to 100% | 11 | 30,472 |

Note against main, same questions: 4 fixed, 0 broken. Fixed: 8e91e7d9 (siblings), bf659f65 (albums), 982b5123 and gpt4_d6585ce9 (temporal; the note only fires on counting questions, so these two may be run-to-run noise). Exact McNemar on 4 against 0: p = 0.125, so not settled at 50 questions.

Still wrong with the note: gpt4_2f8be40d (weddings) and 6d550036 (projects), which the whole history also gets wrong, and ba358f49 (Rachel's age). Each searched once.

Raw answers: `answers-main.jsonl`, `answers-tally-note.jsonl`.
