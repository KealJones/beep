# Pools a BEAM rejudge per arm and runs paired bootstraps (10,000 resamples, seed 20261202), Beep packet vs each arm.
#   python3 evals/scripts/beam-pool.py evals/runs/beam-500K-luna/judged-codex.jsonl
# shortcut: answers that failed or came back empty score 0 without a judge call and are missing here (conv 7 full context: 19 of 20); read the summary for those arms.
import json, random, re, statistics as st, sys

rows = {}
for line in open(sys.argv[1]):
    r = json.loads(line)
    for key, v in r["verdicts"].items():
        arm = re.sub(r"beam-\w+-beep-\d+:", "", key.split("|")[0])  # one name per arm across conversations
        rows.setdefault(r["questionId"], {})[arm] = v["score"]

for arm in sorted({a for r in rows.values() for a in r}):
    v = [r[arm] for r in rows.values() if arm in r]
    print(f"{arm:16s} n={len(v):3d} {100 * st.mean(v):.1f}%")

random.seed(20261202)
for other in ["cc-search", "cc-automemory", "cc-autocompact", "bare", "packet-notools"]:
    d = [r["packet"] - r[other] for r in rows.values() if "packet" in r and other in r]
    means = sorted(st.mean(random.choices(d, k=len(d))) for _ in range(10000))
    print(f"packet - {other}: n={len(d)} {100 * st.mean(d):+.1f} [{100 * means[250]:+.1f}, {100 * means[9749]:+.1f}]"
          f"  better on {sum(x > 0 for x in d)}, worse on {sum(x < 0 for x in d)}")
