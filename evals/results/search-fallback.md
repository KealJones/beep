# search_history fallback on an empty result: LongMemEval_S dev slice

`node --experimental-strip-types evals/loop/search-fallback.ts`, run 2026-12-01. Queries are each dev question as asked (no bad-query rewording set exists yet). The fallback would hand back the top 1-3 ungated units, marked low confidence, only when the builder's gated retrieval is empty. On the should-be-empty tiers every unit is a false inclusion. Not adopted: see docs/decisions.md, 2026-12-01.

## claude

Answerable dev questions whose gated search_history comes back empty: 1 of 47.

| Fallback size | Empty searches with some evidence in it | With every evidence turn's unit |
| --- | --- | --- |
| top 1 | 0 of 1 (0.0%) | 0 of 1 |
| top 2 | 0 of 1 (0.0%) | 0 of 1 |
| top 3 | 0 of 1 (0.0%) | 0 of 1 |

| Tier | Prompts | Gated search empty | Gated false inclusions / prompt | Added by top 1 / 2 / 3 fallback, per prompt |
| --- | --- | --- | --- | --- |
| tier1-off-history | 1250 | 616 (49.3%) | 4.54 | 0.49 / 0.99 / 1.48 |
| tier1t-time-phrases | 600 | 438 (73.0%) | 2.96 | 0.73 / 1.46 / 2.19 |
| tier2-cross-history | 50 | 24 (48.0%) | 7.26 | 0.48 / 0.96 / 1.44 |
| tier3-evidence-ablated | 47 | 26 (55.3%) | 5.70 | 0.55 / 1.11 / 1.66 |

## small-local

Answerable dev questions whose gated search_history comes back empty: 8 of 47.

| Fallback size | Empty searches with some evidence in it | With every evidence turn's unit |
| --- | --- | --- |
| top 1 | 4 of 8 (50.0%) | 1 of 8 |
| top 2 | 5 of 8 (62.5%) | 1 of 8 |
| top 3 | 5 of 8 (62.5%) | 2 of 8 |

| Tier | Prompts | Gated search empty | Gated false inclusions / prompt | Added by top 1 / 2 / 3 fallback, per prompt |
| --- | --- | --- | --- | --- |
| tier1-off-history | 1250 | 956 (76.5%) | 1.09 | 0.76 / 1.53 / 2.29 |
| tier1t-time-phrases | 600 | 578 (96.3%) | 0.13 | 0.96 / 1.93 / 2.89 |
| tier2-cross-history | 50 | 37 (74.0%) | 0.98 | 0.74 / 1.48 / 2.22 |
| tier3-evidence-ablated | 47 | 38 (80.9%) | 0.70 | 0.81 / 1.62 / 2.43 |

