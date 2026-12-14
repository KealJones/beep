# Streams longmemeval_m_cleaned.json (2.7 GB, too big for JSON.parse) and writes the questions
# whose ids are in a slice file (or not in it, with --rest) to a smaller file the evals can load.
#   python3 evals/scripts/split-longmemeval-m.py evals/data/longmemeval/longmemeval_m_cleaned.json evals/slices/longmemeval-s-dev50.json out.json [--rest] [--chunk i/n]
import json, sys, ijson
src, slice_path, out = sys.argv[1:4]
rest = "--rest" in sys.argv
i, n = map(int, sys.argv[sys.argv.index("--chunk") + 1].split("/")) if "--chunk" in sys.argv else (0, 1)
ids = set(json.load(open(slice_path))["ids"])
seen = kept = 0
with open(src, "rb") as f, open(out, "w") as o:
    o.write("[")
    for q in ijson.items(f, "item", use_float=True):
        if (q["question_id"] in ids) == rest: continue
        seen += 1
        if seen % n != i: continue
        o.write(("," if kept else "") + json.dumps(q))
        kept += 1
    o.write("]")
print(f"kept {kept} -> {out}")
