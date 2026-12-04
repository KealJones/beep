#!/usr/bin/env python3
"""Downloads BEAM (Mohammadta/BEAM on Hugging Face, CC BY-SA 4.0) into evals/data/beam/<split>.jsonl.

One conversation per line:
  {"conversation_id", "split", "sessions": [{"anchor", "turns": [{"role", "content", "marker", "index", "id", "question_type"}]}],
   "questions": [{"category", ...the benchmark's own fields}]}

`content` is the turn's text with BEAM's " ->-> n,m" marker taken off (the reader never sees it); `marker` keeps it.
`probing_questions` is a Python literal in the dataset, not JSON, so it's read with ast.literal_eval.
Uses only the standard library and the datasets-server rows API, one conversation per request.

  python3 evals/scripts/prep-beam.py            # all three splits: 100K, 500K, 1M
  python3 evals/scripts/prep-beam.py 100K       # one split
Rerun it after a rate limit: finished splits are skipped and a half-done one picks up where it stopped.
"""
import ast
import json
import os
import re
import sys
import time
import urllib.request

SPLITS = {"100K": 20, "500K": 35, "1M": 35}
ROWS = "https://datasets-server.huggingface.co/rows?dataset=Mohammadta/BEAM&config=default&split={split}&offset={i}&length=1"
INFO = "https://huggingface.co/api/datasets/Mohammadta/BEAM"
OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "data", "beam")
# A marker ends a user turn: " ->-> 1,1", " ->-> 8,N/A" for a few, or " ->-> 10," with the second number missing (1M). Taken off wherever it is.
MARKER = re.compile(r"\s*->->\s*([^\s,]+\s*,\s*[^\s,]*)\s*")


def get(url, tries=10):
    for attempt in range(tries):
        try:
            with urllib.request.urlopen(url, timeout=120) as r:
                return json.load(r)
        except Exception as e:  # rate limits and dropped connections: wait and try again
            if attempt == tries - 1:
                raise
            # The server's Retry-After when it sends one, else doubling up to two minutes (about 9 minutes in all).
            after = getattr(e, "headers", None) and e.headers.get("Retry-After")
            wait = int(after) if after and after.isdigit() else min(2 ** attempt, 120)
            print(f"  {e}; retrying in {wait}s", file=sys.stderr)
            time.sleep(wait)


def lines(path):
    """Complete lines in a file (a half-written last line is cut off), or 0 if it isn't there."""
    if not os.path.exists(path):
        return 0
    with open(path, encoding="utf-8") as f:
        text = f.read()
    whole = text[: text.rfind("\n") + 1]
    if whole != text:
        with open(path, "w", encoding="utf-8") as f:
            f.write(whole)
    return whole.count("\n")


def strip(content):
    markers = [m.group(1).replace(" ", "") for m in MARKER.finditer(content)]
    return MARKER.sub(" ", content).strip(), markers


def conversation(row, split):
    sessions = []
    for chat in row["chat"]:
        anchors = [t["time_anchor"] for t in chat if t.get("time_anchor")]
        if len(anchors) != 1:
            raise ValueError(f"conversation {row['conversation_id']}: a session has {len(anchors)} time anchors, expected 1")
        turns = []
        for t in chat:
            text, markers = strip(t["content"])
            if "->->" in text:
                raise ValueError(f"conversation {row['conversation_id']}, turn {t['id']}: a marker survived stripping")
            turns.append({"role": t["role"], "content": text, "marker": ",".join(markers) or None, "index": t.get("index"), "id": t["id"], "question_type": t.get("question_type")})
        sessions.append({"anchor": anchors[0], "turns": turns})
    probing = ast.literal_eval(row["probing_questions"])
    questions = [{"category": category, **q} for category, qs in probing.items() for q in qs]
    return {"conversation_id": str(row["conversation_id"]), "split": split, "sessions": sessions, "questions": questions}


def main():
    splits = sys.argv[1:] or list(SPLITS)
    unknown = [s for s in splits if s not in SPLITS]
    if unknown:
        sys.exit(f"Unknown split {unknown[0]}: use {', '.join(SPLITS)}.")
    os.makedirs(OUT, exist_ok=True)
    info = get(INFO)
    for split in splits:
        first = get(ROWS.format(split=split, i=0))
        total = first["num_rows_total"]
        if total != SPLITS[split]:
            print(f"{split}: the dataset has {total} conversations, expected {SPLITS[split]}", file=sys.stderr)
        path = os.path.join(OUT, f"{split}.jsonl")
        if lines(path) == total:
            print(f"{split}: already here, skipped (delete {split}.jsonl to fetch it again)", file=sys.stderr)
            continue
        # A run that stopped partway (a rate limit) left its conversations in .part: keep them and carry on.
        done = lines(path + ".part")
        if done:
            print(f"{split}: picking up at {done + 1}/{total}", file=sys.stderr)
        with open(path + ".part", "a", encoding="utf-8") as f:
            for i in range(done, total):
                page = first if i == 0 else get(ROWS.format(split=split, i=i))
                if page["rows"][0].get("truncated_cells"):
                    raise ValueError(f"{split} row {i}: the rows API truncated {page['rows'][0]['truncated_cells']}")
                f.write(json.dumps(conversation(page["rows"][0]["row"], split), ensure_ascii=False) + "\n")
                print(f"{split}: {i + 1}/{total}", file=sys.stderr)
        os.replace(path + ".part", path)
    # The dataset revision these files came from, so a run can say which one it used.
    with open(os.path.join(OUT, "meta.json"), "w") as f:
        json.dump({"dataset": "Mohammadta/BEAM", "sha": info.get("sha"), "lastModified": info.get("lastModified"), "fetched": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())}, f, indent=2)
    print(f"Wrote {', '.join(splits)} to {os.path.normpath(OUT)} (dataset revision {info.get('sha')}).")


if __name__ == "__main__":
    main()
