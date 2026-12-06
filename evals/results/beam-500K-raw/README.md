# BEAM-500K raw runs

Every answer and judge verdict behind [beam-500K.md](../beam-500K.md), as the runs wrote them. BEAM's conversations are synthetic; nothing here comes from a real chat.

Rebuild the headline table and the paired intervals without calling any model:

```sh
python3 evals/scripts/beam-pool.py evals/results/beam-500K-raw/judged-luna.jsonl
```

| File | What |
| --- | --- |
| `beep/conversation-<id>.jsonl` | Beep's arms, one line per question per arm: the answer, packet and context tokens, tool calls and queries, and the Sonnet 5.5 score |
| `beep/conversation-7-full-context-rerun.jsonl` | Full context (A) on conversation 7, rerun after the fix dated 2026-12-04 in the preregistration |
| `claude-code/answers.jsonl` | Claude Code's three setups on all five conversations, with token accounting, compactions and the Sonnet 5.5 score |
| `claude-code/run.json`, `system-prompt.txt`, `summary.md` | That run's settings, the system prompt it used, and its own summary |
| `judged-luna.jsonl` | GPT-6 Luna's blind verdicts: one line per question, all setups scored in one call with labels hidden (`labels` maps each letter back) |

Two things to know:

- Beep's packet answer to `beam-500K-3-abstention-1` is empty. Opus's safeguards flagged the question as a false positive, and the harness logged it as `ClaudeCliOutage`. It's left out, so Beep's pairs are 99.
- `conversation-14.jsonl` has `beam-500K-14-abstention-0` twice for the `bare` arm, from a retried call. Both scored 1.
