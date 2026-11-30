# /// script
# requires-python = ">=3.10"
# dependencies = ["model2vec", "numpy"]
# ///
# Facts probe: can a small model pull the durable facts out of one exchange of a real chat?
# The answer key is hand-written facts for a fixed sample of exchanges. It's private, so it never goes in this repo.
#
#   uv run evals/loop/facts-probe.py sample evals/data/picked/*.json > sample.json
#   uv run --with torch --with transformers --with accelerate evals/loop/facts-probe.py run sample.json key.json Qwen/Qwen3-1.7B [...]
#
# A key fact counts as found when an extracted fact sits close to it in embedding space (the embedder core uses).
# shortcut: embedding match is crude for short sentences; hand-check the best model's outputs before trusting a number.

import glob, json, random, re, sys
import numpy as np

SEED, N, MIN_WORDS, MATCH = 11, 40, 15, 0.55
clip = lambda s, n: s if len(s) <= n else s[: n - 1] + "…"

PROMPT = """Here is one exchange from a long chat between a user and an assistant.

User: {user}
Assistant: {assistant}

List the facts from this exchange worth remembering in a future conversation with this user: decisions, plans,
preferences, ideas they proposed, and facts about their life, work or projects. Only what the USER said, not what the
assistant said. Skip questions, small talk and passing moods. One short fact per line, each starting with "- ".
If there is nothing worth remembering, answer NONE."""


def sample(paths):
    ex = []
    for f in sorted(paths):
        t = json.load(open(f))["turns"]
        k = f.split("/")[-1][:15]
        users = [i for i, x in enumerate(t) if x["role"] == "user" and x["content"].strip()]
        for i in users[1:]:  # the opener names the topic too plainly
            u = t[i]["content"].strip()
            a = t[i + 1]["content"].strip() if i + 1 < len(t) and t[i + 1]["role"] == "assistant" else ""
            if len(u.split()) >= MIN_WORDS:
                ex.append({"id": f"{k}#{i}", "user": u, "assistant": a})
    random.Random(SEED).shuffle(ex)
    return ex[:N]


def facts_in(text):
    """The "- " lines of a reply; NONE or no list means no facts."""
    return [m.strip() for m in re.findall(r"^\s*[-*•]\s+(.+)$", text, re.M) if m.strip() and m.strip().upper() != "NONE"]


def score(name, key, got, embed):
    found = total = right = said = quiet_ok = quiet = 0
    for k, g in ((key[i], got[i]) for i in key):
        total += len(k)
        said += len(g)
        if not k:
            quiet += 1
            quiet_ok += not g
        if k and g:
            sim = embed(k) @ embed(g).T
            found += int((sim.max(1) >= MATCH).sum())
            right += int((sim.max(0) >= MATCH).sum())
    return {"arm": name, "recall": round(found / max(1, total), 3), "precision": round(right / max(1, said), 3),
            "quiet_when_nothing": round(quiet_ok / max(1, quiet), 3), "facts_per_exchange": round(said / len(key), 2),
            "key_facts": total}


def run(sample_path, key_path, models):
    import torch
    from model2vec import StaticModel
    from transformers import AutoModelForCausalLM, AutoTokenizer

    ex = {e["id"]: e for e in json.load(open(sample_path))}
    key = json.load(open(key_path))
    assert set(key) == set(ex), "key and sample disagree on which exchanges"
    m2v = StaticModel.from_pretrained("minishlab/potion-retrieval-32M")

    def embed(texts):
        v = m2v.encode(texts)
        return v / (np.linalg.norm(v, axis=1, keepdims=True) + 1e-9)

    for name in models:
        try:
            tok = AutoTokenizer.from_pretrained(name, trust_remote_code=True)
            model = AutoModelForCausalLM.from_pretrained(name, trust_remote_code=True, dtype=torch.bfloat16, device_map="cuda")
            kw = {"enable_thinking": False} if "qwen3" in name.lower() else {}
            got, raw = {}, {}
            for i, e in ex.items():
                p = PROMPT.format(user=clip(e["user"], 1500), assistant=clip(e["assistant"], 600))
                enc = tok(tok.apply_chat_template([{"role": "user", "content": p}], tokenize=False, add_generation_prompt=True, **kw),
                          return_tensors="pt", add_special_tokens=False).to("cuda")
                with torch.no_grad():
                    out = model.generate(**enc, max_new_tokens=160, do_sample=False)
                raw[i] = tok.decode(out[0, enc["input_ids"].shape[1] :], skip_special_tokens=True)
                got[i] = facts_in(raw[i])
            print(json.dumps(score(name, key, got, embed)), flush=True)
            # Outputs stay on the job's disk and in its private logs, for a hand check; never in the repo.
            print("RAW " + json.dumps({"arm": name, "raw": raw}), flush=True)
            del model
            torch.cuda.empty_cache()
        except Exception as e:  # one model failing shouldn't sink the rest
            print(json.dumps({"arm": name, "error": f"{type(e).__name__}: {e}"[:300]}), flush=True)


def selfcheck():
    assert facts_in("- likes 86\n* uses Tilde\nNONE") == ["likes 86", "uses Tilde"] and facts_in("NONE") == [] and facts_in("- NONE") == []
    words = sorted({"a", "b", "c"})
    onehot = lambda ts: np.array([[float(t == w) for w in words] for t in ts])
    r = score("t", {"1": ["a", "b"], "2": []}, {"1": ["a", "c"], "2": ["b"]}, onehot)
    assert (r["recall"], r["precision"], r["quiet_when_nothing"]) == (0.5, 0.333, 0.0), r


if __name__ == "__main__":
    selfcheck()
    cmd, args = sys.argv[1], sys.argv[2:]
    if cmd == "sample":
        print(json.dumps(sample(args)))
    elif cmd == "run":
        run(args[0], args[1], args[2:])
