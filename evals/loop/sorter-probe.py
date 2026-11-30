# /// script
# requires-python = ">=3.10"
# dependencies = ["model2vec", "numpy"]
# ///
# Sorter probe: interleaves real chats into one fake endless stream, then scores how well a sorter puts each exchange
# back in its chat (an existing thread, or NEW). Labels come free: each chat was one thread when it happened.
# Decisions use the true history so far ("teacher forcing"), so every step is independent and LLM calls can batch.
#
#   uv run evals/loop/sorter-probe.py stream evals/data/picked/*.json > stream.json
#   uv run evals/loop/sorter-probe.py baselines stream.json
#   uv run --with torch --with transformers --with accelerate evals/loop/sorter-probe.py llm stream.json Qwen/Qwen3-1.7B [...]
#
# Output is numbers only: chat text never leaves evals/data/ (the repo is public).
# shortcut: Python, not core's TS, since the GPU model stack is Python; the real sorter gets ported once a model earns its place.

import json, random, re, sys
import numpy as np

SEED, MEAN_RUN, MIN_START_WORDS, K, PER_CHAT = 7, 4, 8, 5, 60
clip = lambda s, n: s if len(s) <= n else s[: n - 1] + "…"


def exchanges(chat):
    """User turn plus the assistant reply after it. The opener is dropped: it names the topic too plainly."""
    out, turns = [], chat["turns"]
    for i, t in enumerate(turns):
        if t["role"] == "user" and t["content"].strip():
            nxt = turns[i + 1]["content"] if i + 1 < len(turns) and turns[i + 1]["role"] == "assistant" else ""
            out.append({"user": t["content"].strip(), "assistant": nxt.strip()})
    return out[1 : PER_CHAT + 1]


def stream(paths):
    rng = random.Random(SEED)
    chats = {}
    for p in paths:
        c = json.load(open(p))
        # Branches of one chat are the same thread.
        key = re.sub(r"^(Branch · )+", "", c.get("title") or c["id"])
        have = chats.setdefault(key, [])
        seen = {e["user"] for e in have}  # a branch repeats the chat it branched from
        have.extend(e for e in exchanges(c) if e["user"] not in seen)
    names = sorted(chats)
    label = {n: f"c{i:02d}" for i, n in enumerate(names)}
    pos = {n: 0 for n in names}
    out = []
    while any(pos[n] < len(chats[n]) for n in names):
        n = rng.choice([n for n in names if pos[n] < len(chats[n])])
        want = max(1, int(rng.expovariate(1 / MEAN_RUN)) + 1)
        ex = chats[n]
        start = pos[n]
        # A run only ends before a real message, so a switch never lands on "ok go".
        while pos[n] < len(ex) and (pos[n] - start < want or len(ex[pos[n]]["user"].split()) < MIN_START_WORDS):
            out.append({"thread": label[n], **ex[pos[n]]})
            pos[n] += 1
    return out


def gold(steps):
    seen, g = set(), []
    for s in steps:
        g.append(s["thread"] if s["thread"] in seen else "NEW")
        seen.add(s["thread"])
    return g


def embed_all(steps):
    from model2vec import StaticModel

    m = StaticModel.from_pretrained("minishlab/potion-retrieval-32M")  # the embedder core's packets use
    v = m.encode([clip(s["user"], 1500) + "\n" + clip(s["assistant"], 800) for s in steps])
    return v / (np.linalg.norm(v, axis=1, keepdims=True) + 1e-9)


def candidates(steps, vecs, i, k=K):
    """Threads seen before step i, ranked by similarity to their last 3 exchanges; the previous thread always rides along."""
    recent = {}
    for j in range(i):
        recent.setdefault(steps[j]["thread"], []).append(j)
    if not recent:
        return [], {}
    score = {t: float(vecs[i] @ vecs[js[-3:]].mean(0)) for t, js in recent.items()}
    ranked = sorted(score, key=score.get, reverse=True)[:k]
    prev = steps[i - 1]["thread"]
    if prev not in ranked:
        ranked = ranked[: k - 1] + [prev]
    return ranked, score


def report(name, steps, pred):
    g = gold(steps)
    sw = [i for i in range(1, len(steps)) if steps[i]["thread"] != steps[i - 1]["thread"]]
    st = [i for i in range(1, len(steps)) if steps[i]["thread"] == steps[i - 1]["thread"]]
    acc = lambda ix: sum(pred[i] == g[i] for i in ix) / max(1, len(ix))
    new = [i for i in range(len(steps)) if g[i] == "NEW"]
    said_new = [i for i in range(len(steps)) if pred[i] == "NEW"]
    return {
        "arm": name,
        "all": round(acc(range(len(steps))), 3),
        "stay": round(acc(st), 3),
        "switch": round(acc(sw), 3),
        "new_recall": round(acc(new), 3),
        "new_precision": round(sum(g[i] == "NEW" for i in said_new) / max(1, len(said_new)), 3),
        "n": len(steps),
        "switches": len(sw),
    }


def baselines(steps):
    vecs = embed_all(steps)
    g = gold(steps)
    rows = [report("always stay", steps, ["NEW"] + [s["thread"] for s in steps[:-1]])]
    cands = [candidates(steps, vecs, i) for i in range(len(steps))]
    recall = [g[i] == "NEW" or g[i] in cands[i][0] for i in range(len(steps))]
    for th in (0.1, 0.2, 0.3):
        pred = [c[0] if c and sc[c[0]] >= th else "NEW" for c, sc in cands]
        rows.append(report(f"embedding top-1, NEW below {th}", steps, pred))
    rows.append(report("embedding top-1, never NEW", steps, [c[0] if c else "NEW" for c, _ in cands]))
    # Stay with the previous thread unless another one beats it by a margin: stickiness plus a switch detector.
    for margin in (0.0, 0.05, 0.1, 0.15, 0.2):
        pred = ["NEW"]
        for i in range(1, len(steps)):
            c, sc = cands[i]
            prev = steps[i - 1]["thread"]
            pred.append(c[0] if sc[c[0]] - sc[prev] > margin else prev)
        rows.append(report(f"stay unless another thread wins by {margin}", steps, pred))
    print(json.dumps({"candidate_recall@K": round(sum(recall) / len(recall), 3), "K": K}))
    for r in rows:
        print(json.dumps(r))


PROMPT = """You sort messages in one endless chat into threads. Each thread is one ongoing subject.
Most messages continue the same thread as the previous exchange (thread A). Pick a different letter only if the
NEW EXCHANGE is clearly about that thread's subject. Answer NEW only if it starts a subject none of them cover.

Previous exchange (thread {prev}):
{previous}

Threads:
{threads}

NEW EXCHANGE:
User: {user}
Assistant: {assistant}

Answer with one letter ({letters}) or NEW, nothing else."""


def llm(steps, models):
    import torch
    from transformers import AutoModelForCausalLM, AutoTokenizer

    vecs = embed_all(steps)
    by = {}
    prompts, maps = [], []
    for i, s in enumerate(steps):
        ranked, _ = candidates(steps, vecs, i)
        if i:  # the previous thread is always A, matching the prompt
            ranked = [steps[i - 1]["thread"]] + [t for t in ranked if t != steps[i - 1]["thread"]]
        letters = "ABCDEF"[: len(ranked)]
        blocks = []
        for L, t in zip(letters, ranked):
            last = [steps[j] for j in by.get(t, [])[-2:]]
            blocks.append(f"[{L}] " + " / ".join(clip(x["user"], 250) for x in last))
        prev = steps[i - 1] if i else None
        prev_letter = letters[ranked.index(prev["thread"])] if prev and prev["thread"] in ranked else "-"
        prompts.append(
            PROMPT.format(
                prev=prev_letter,
                previous=f"User: {clip(prev['user'], 300)}\nAssistant: {clip(prev['assistant'], 300)}" if prev else "(none)",
                threads="\n".join(blocks) or "(none yet)",
                user=clip(s["user"], 700),
                assistant=clip(s["assistant"], 500),
                letters=", ".join(letters) or "none",
            )
        )
        maps.append(dict(zip(letters, ranked)))
        by.setdefault(s["thread"], []).append(i)
    for name in models:
        try:
            tok = AutoTokenizer.from_pretrained(name, trust_remote_code=True)
            model = AutoModelForCausalLM.from_pretrained(name, trust_remote_code=True, dtype=torch.bfloat16, device_map="cuda")
            kw = {"enable_thinking": False} if "qwen3" in name.lower() else {}
            chat = lambda p: tok.apply_chat_template([{"role": "user", "content": p}], tokenize=False, add_generation_prompt=True, **kw)
            # Sanity: a model that can't say OK here is broken in this setup, not bad at sorting.
            enc = tok(chat("Reply with just the word OK."), return_tensors="pt", add_special_tokens=False).to("cuda")
            sanity = tok.decode(model.generate(**enc, max_new_tokens=5, do_sample=False)[0, enc["input_ids"].shape[1] :], skip_special_tokens=True)
            # Each option's score is the log-probability of its first token, so a model that would have written
            # "**Answer: C" still counts as picking C. One prompt at a time: no padding to trip up conv layers.
            ids = {o: {t[0] for t in (tok.encode(o, add_special_tokens=False), tok.encode(" " + o, add_special_tokens=False)) if t} for o in "ABCDEF"}
            ids["NEW"] = {t[0] for t in (tok.encode("NEW", add_special_tokens=False), tok.encode(" NEW", add_special_tokens=False)) if t}
            scores = []
            for p, mp in zip(prompts, maps):
                enc = tok(chat(p), return_tensors="pt", add_special_tokens=False).to("cuda")
                with torch.no_grad():
                    logp = torch.log_softmax(model(**enc).logits[0, -1].float(), -1)
                scores.append({o: max(logp[t].item() for t in ids[o]) for o in [*mp, "NEW"]})
            for m in MARGINS:
                pred = [decide(sc, mp, m) for sc, mp in zip(scores, maps)]
                print(json.dumps({**report(f"{name}, stay bonus {m}", steps, pred), "sanity": sanity}), flush=True)
            del model
            torch.cuda.empty_cache()
        except Exception as e:  # one model failing (gated, unsupported) shouldn't sink the rest
            print(json.dumps({"arm": name, "error": f"{type(e).__name__}: {e}"[:300]}), flush=True)


MARGINS = (0, 1, 2, 3, 4, 6)


def decide(scores, letter_to_thread, stay_bonus):
    """Highest-scoring option, with the previous thread (always A) given a head start in log-probability."""
    best = max(scores, key=lambda o: scores[o] + (stay_bonus if o == "A" else 0))
    return letter_to_thread.get(best, "NEW")


def selfcheck():
    steps = [{"thread": t, "user": "", "assistant": ""} for t in ["a", "a", "b", "a", "c"]]
    assert gold(steps) == ["NEW", "a", "NEW", "a", "NEW"]
    r = report("t", steps, ["NEW", "a", "NEW", "b", "NEW"])
    assert r["stay"] == 1.0 and r["switch"] == 0.667 and r["new_recall"] == 1.0, r
    sc = {"A": -3.0, "B": -1.0, "NEW": -2.0}
    assert decide(sc, {"A": "x", "B": "y"}, 0) == "y" and decide(sc, {"A": "x", "B": "y"}, 3) == "x" and decide({"NEW": 0.0}, {}, 9) == "NEW"


if __name__ == "__main__":
    selfcheck()
    cmd, args = sys.argv[1], sys.argv[2:]
    if cmd == "stream":
        print(json.dumps(stream(args)))
    elif cmd == "baselines":
        baselines(json.load(open(args[0])))
    elif cmd == "llm":
        llm(json.load(open(args[0])), args[1:])
