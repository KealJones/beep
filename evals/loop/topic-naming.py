# Topic naming test: does a model, following the topics instruction, name interleaved real turns so that areas match
# projects and threads don't split too fine? A model (Claude Haiku on a Claude plan, through subagents) stands in for the
# reply model and tags the stream in chunks, each seeing the names used so far, as the packet's topic list would show.
#
# The folder holds stream.json: a list of {"i", "chat", "group", "msg", "reply"}, the turns in stream order with their
# source chat and project (group). It's built from private chats and stays out of git, like everything this writes.
#
#   python3 evals/loop/topic-naming.py chunks DIR            # writes DIR/chunk{k}.txt, 32 turns each
#   python3 evals/loop/topic-naming.py prompt DIR nested K   # the prompt for chunk K; a subagent writes DIR/nested-K.jsonl
#   python3 evals/loop/topic-naming.py score DIR [nested] [flat]
#
# Run the prompts in order (chunk K's prompt reads the labels of chunks before it). Then
# `evals/loop/topic-merge.ts DIR` counts threads after merging. Numbers only go in evals/results/topic-sort.md.

import collections, itertools, json, sys
from pathlib import Path

CHUNK = 32
# Keep NESTED equal to the naming part of core's TOPICS_NOTE (packages/core/src/topics.ts); a test checks it.
NESTED = (
    "Name what the user's message was about as one to three topics, each written `area / thread`: the area is the broad project or part of life it belongs to (one or two lowercase words, like a project name), and the thread is the specific piece of work or subject inside that area (two to five lowercase words). "
    "A thread is work that lasts days, like a PR or a feature, not one question. "
    "Reuse an area and thread from the topic list whenever one fits; reuse the area and make a new thread when it's a new piece of the same project; only make a new area for something genuinely new."
)
# Closed PR #5's flat names, kept to compare against.
FLAT = "End every reply with one last line, <topics>name; name</topics>, naming what the user's message was about in one to three short lowercase names of two to four words. Reuse a name from the topic list whenever one fits, and only make a new one for something new."


def stream(d):
    return json.load(open(d / "stream.json"))


def chunks(d):
    s = stream(d)
    for k in range(0, len(s), CHUNK):
        out = []
        for x in s[k : k + CHUNK]:
            out += [f"### Turn {x['i']}", f"USER: {x['msg']}", f"ASSISTANT REPLY (start): {x['reply']}", ""]
        (d / f"chunk{k // CHUNK}.txt").write_text("\n".join(out))


def load(d, variant):
    out = {}
    for f in sorted(d.glob(f"{variant}-*.jsonl")):
        for line in f.read_text().splitlines():
            if line.strip():
                r = json.loads(line)
                out[r["i"]] = r["topics"]
    return out


def prompt(d, variant, c):
    prev = []
    for k in range(c):
        prev += [{"topics": t} for _, t in sorted(load_one(d / f"{variant}-{k}.jsonl").items())]
    names = []
    for r in reversed(prev):
        for t in r["topics"]:
            if t not in names:
                names.append(t)
    names = names[:40]
    rule = FLAT if variant == "flat" else NESTED
    listed = "; ".join(names) if names else "(none yet)"
    print(f"""You are standing in for a chat assistant's topic tagger in a test. Tool rule: use ONLY the Read and Write tools. Do not use Bash or any other tool.

The instruction the assistant follows on every turn:
"{rule}"

Read {d}/chunk{c}.txt. It holds up to {CHUNK} consecutive user turns from ONE long chat with a single person (the turns jump between subjects). Each turn shows the user's message and the start of the assistant's reply to it.

Go through the turns strictly in order. For each turn, pick its topic names exactly as the assistant would at the end of its reply, following the instruction above. When you judge a turn, use only: the topic list so far, the two turns just before it, and the turn itself; don't use turns after it. The topic list starts as:
Topics so far: {listed}
Every name you use is added to the front of that list for the following turns.

Write {d}/{variant}-{c}.jsonl with one JSON object per line, in order: {{"i": <turn number>, "topics": ["name", ...]}}. Names lowercase, exactly as you'd write them in the tag. No other text in the file. Then reply with just: done.""")


def load_one(path):
    out = {}
    if path.exists():
        for line in path.read_text().splitlines():
            if line.strip():
                r = json.loads(line)
                out[r["i"]] = r["topics"]
    return out


def pairwise(keys, truth):
    ids = [i for i in keys if keys[i] is not None]
    tp = fp = fn = 0
    for a, b in itertools.combinations(ids, 2):
        same_k, same_t = keys[a] == keys[b], truth[a] == truth[b]
        tp += same_k and same_t
        fp += same_k and not same_t
        fn += (not same_k) and same_t
    p = tp / (tp + fp) if tp + fp else 0
    r = tp / (tp + fn) if tp + fn else 0
    return p, r, 2 * p * r / (p + r) if p + r else 0


def frag(keys, truth):
    """Names per truth label, names that mix truth labels, and names in all."""
    by, mix = collections.defaultdict(set), collections.defaultdict(set)
    for i, k in keys.items():
        if k is not None:
            by[truth[i]].add(k)
            mix[k].add(truth[i])
    return sum(len(s) for s in by.values()) / len(by), sum(1 for s in mix.values() if len(s) > 1), len(mix)


def report(d, variant):
    """Counts only: no names or text, so the output can go in the results."""
    s, t = stream(d), load(d, variant)
    chat, group = {x["i"]: x["chat"] for x in s}, {x["i"]: x["group"] for x in s}
    first = {i: (t[i][0] if t[i] else None) for i in t}
    seen, reuse = set(), 0
    for i in sorted(t):
        reuse += first[i] in seen
        seen.update(t[i])
    # Coming back to a chat after a switch: does the turn reuse a name used for that chat before?
    used, ret, ret_ok, prev = collections.defaultdict(set), 0, 0, None
    for x in s:
        i = x["i"]
        if i not in t:
            continue
        if prev is not None and prev != x["chat"] and used[x["chat"]]:
            ret += 1
            ret_ok += bool(set(t[i]) & used[x["chat"]])
        used[x["chat"]].update(t[i])
        prev = x["chat"]
    out = {"turns": len(t), "reuse_rate": reuse / max(1, len(t)), "return_reuse": (ret_ok, ret)}
    if variant == "flat":
        out["name_vs_chat"] = pairwise(first, chat)
        out["names_per_chat, mixed_names, names"] = frag(first, chat)
    else:
        area = {i: (k.split("/")[0].strip() if k else None) for i, k in first.items()}
        out["area_vs_group"] = pairwise(area, group)
        out["thread_vs_chat"] = pairwise(first, chat)
        out["areas_per_group, mixed_areas, areas"] = frag(area, group)
        out["threads_per_chat, mixed_threads, threads"] = frag(first, chat)
    return out


if __name__ == "__main__":
    cmd, d = sys.argv[1], Path(sys.argv[2])
    if cmd == "chunks":
        chunks(d)
    elif cmd == "prompt":
        prompt(d, sys.argv[3], int(sys.argv[4]))
    elif cmd == "score":
        for v in sys.argv[3:] or ["nested"]:
            print("==", v)
            for k, val in report(d, v).items():
                if isinstance(val, tuple):
                    val = tuple(round(x, 3) if isinstance(x, float) else x for x in val)
                elif isinstance(val, float):
                    val = round(val, 3)
                print(f"  {k}: {val}")
    else:
        sys.exit(f"unknown command {cmd}")
