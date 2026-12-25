# Contributing

How an idea gets tracked, tested and decided. Every step uses a piece the repo already has; this page puts them in order.

## From idea to decision

1. **Open an issue** labeled `investigation`. One problem per issue: what's wrong now (with a file reference), the idea, and how to test it. The issue holds the discussion and links to the write-up and the PRs.
2. **Ship the experiment switched off,** behind a profile flag (`packages/core/src/profiles.ts`) or as an evals-only arm, with its numbers in the PR. Nothing changes what the app does until the idea is kept.
3. **Write up the results** in [docs/research/](docs/research), with the script that reproduces them (usually in `evals/loop/`), and add an entry to [iteration-log.md](docs/research/iteration-log.md): what was tried, the numbers, kept or not and why, and the branch.
4. **Record the outcome.** A kept idea goes in [decisions.md](docs/decisions.md), dated, with what it replaced, and turns on in every entry point at once. An undecided one goes in [open-questions.md](docs/open-questions.md) with its current lean. If it's on the [prefetch backlog](docs/research/prefetch-ideas-ranked.md), update its Status. Then close or update the issue.

## Rules every experiment follows

- **One code path.** The web app, the CLI and the evals run the same code with the same defaults and settings. An eval that tests something the app doesn't run says so in its name (like `packet-tools`) and in [where the evals still differ from the app](evals/README.md#where-the-evals-still-differ-from-the-app). A change counts as kept only once every entry point runs it.
- **Tune on dev, check once on held-out.** Held-out is run once, at a milestone, and nothing is retuned on what it shows. The 100-question held-out slice is spent; `--split held-out` runs the other 337.
- **Don't merge below the baseline.** A change merges only if it doesn't score below the current numbers: BEAM-500K 82.3% ([evals/results/beam-500K.md](evals/results/beam-500K.md), measured on v0.1.0) and LongMemEval_S held-out recall, 78.9% on claude and 67.4% on small-local ([evals/results/longmemeval-s-heldout100-check.md](evals/results/longmemeval-s-heldout100-check.md)). The free recall check runs on every packet change; BEAM is paid, so it reruns at milestones.
- **Measure everything the change touches,** on both profiles: speed, memory, packet tokens, recall, junk on the should-be-empty sets (false inclusions per prompt), and work saved where it can be measured. The loop's keep rule: raise recall or cut tokens without adding junk. With about 47 dev questions, a change under about 4 points is noise unless it repeats on a second slice.
- **Deterministic first.** No model call in the packet path unless a measurement shows it's worth it. A model-based version runs as a labeled ablation first.
- **Name known limits in the code** with a `shortcut: <the limit>, <when to upgrade>` comment.
- **Free evals by default.** Paid reader runs only at milestones, with an explicit go-ahead.
- **Rerun the benchmark scripts each release:** the recall checks, and `evals/loop/scale-bench.ts` (speed and memory as the history grows) once [#99](https://github.com/KealJones/beep/pull/99) lands. [CHANGELOG.md](CHANGELOG.md) says which version each published number measured.

## Commits and PRs

- Commits are authored by the person making the change, not a bot account. Commits written with Claude end with a trailer naming the model, like `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- Experiments, and anything that changes what the packet sends, go on a branch and through a PR. The R&D loop's branches are `loop/<idea>`. Small fixes can go straight to main.
- Commit messages say what changed and why, in plain words.
