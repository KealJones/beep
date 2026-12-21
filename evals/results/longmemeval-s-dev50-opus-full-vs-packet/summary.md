# LongMemEval_S dev, Opus 5.5: whole history vs the Beep packet

December 12, 2026, at main 3079aae (the packet as shipped, before the counting-question note). 50 dev questions, one run each. Reader and judge are claude-opus-5-5 through `claude -p` on a Claude plan (`--backend claude-cli`, Claude Code 2.1.346), concurrency 2, tools on for both arms (the app's). The run hit a 2-hour limit after 92 answers; the last 8 were run the same way from the same commit and appended.

| Arm | Correct | Searches | Reader cost at list prices | Look-back | Judge |
| --- | ---: | ---: | ---: | ---: | ---: |
| full (whole history pasted in) | 48 / 50 | 0 | $194.33 | – | $1.06 |
| packet | 43 / 50 | 1 | $4.35 | $4.07 (Haiku 5.5) | $1.09 |

By type:

| Type | full | packet |
| --- | ---: | ---: |
| multi-session | 9 / 11 | 6 / 11 |
| temporal-reasoning | 13 / 13 | 12 / 13 |
| knowledge-update | 8 / 8 | 8 / 8 |
| single-session-user | 6 / 6 | 6 / 6 |
| single-session-assistant | 6 / 6 | 6 / 6 |
| single-session-preference | 3 / 3 | 2 / 3 |
| abstention | 3 / 3 | 3 / 3 |

Only full right: 8e91e7d9 (siblings), ba358f49 (Rachel's age), bf659f65 (albums), 0a34ad58 (Tokyo tips), gpt4_1e4a8aec (gardening two weeks ago). Only packet right: none. Both wrong: gpt4_2f8be40d (weddings), 6d550036 (projects).

The packet arm searched once in 50 answers, but that's the harness, not the model. Under `claude -p` with `--tools ""`, Opus 5.5 often calls Beep's tools as real tool_use blocks instead of `<tool_call>` lines; Claude Code answered each with "No such tool available" and the model went on without it, so the eval only saw the final text ("my search tools wouldn't run"). On 8e91e7d9 the hidden call was `recall`. Fixed in the cli-native-tool-calls branch (stream-json, `--max-turns 1`, native calls passed back as tool calls). So the packet arm here ran without working search, and 43/50 undercounts it; it's being rerun with the fix. Issue #105.

Costs: Claude Code reported about 970K prompt tokens per full-arm answer (cache read plus 1-hour cache write) for a history the evals estimate at about 144K, so the full arm came to $194 against an estimate of $30. Part of that: the full arm sends the transcript in as a saved session in chat-sized pieces, each one rereading what came before, and a turned-away tool call made Claude Code run a second pass. See issue #111.
