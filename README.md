# Vocabulary-gap experiment files

This branch only holds data files (a release would be the usual home; this session could not make one).

Files from the Dec 11, 2026 vocabulary-gap experiments (PR #97). Neither is used by the app; both are only read by evals/loop/gap-sweep.ts and friends. Write-up: docs/research/vocab-gap-2026-12-11.md on the reply-vectors branch.

- reply-potion-base-8M.json: a 256x256 linear query adapter for minishlab/potion-base-8M, trained with InfoNCE from the identity on prompt -> reply pairs from OpenAssistant/oasst1 (7,832 pairs, epoch 13). Held-out top-1 0.647 vs 0.595 without it. In the packet it changed nothing on LongMemEval_S (82.6% vs 82.9%). Goes in evals/data/adapters/. Made by evals/scripts/fit-reply-adapter.py.
- doc2query-haiku-longmemeval-s.jsonl.gz: 3 to 5 questions per LongMemEval_S user turn written by Claude Haiku 5.5 (the `haiku` alias) (76,914 turns, 20,797 got none), keyed by a hash of the turn text. gunzip to evals/data/doc2query/haiku.jsonl. Made by evals/loop/doc2query.ts. LongMemEval is MIT licensed.

sha256 in SHA256SUMS.
