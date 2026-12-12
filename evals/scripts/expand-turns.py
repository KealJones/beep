# Local, deterministic document expansion for user turns (evals/loop/gap-sweep.ts reads the output):
#   t5      doc2query/msmarco-t5-small-v1 (60M), 3 questions per turn by beam search (no sampling, so the same every run)
#   sparse  opensearch-neural-sparse-encoding-doc-v3-distill: an "inference-free" learned-sparse model, only the stored
#           side runs a model; its top expansion words (ones the turn doesn't already use) are appended. First 128
#           tokens of a turn (MAXLEN), where people say what the turn is about.
#
#   shimmer minishlab/shimmer (851 KB, model2vec sparse): the turn's top-weighted vocabulary tokens it doesn't already
#           use, from the document side alone (no corpus statistics); pip install "model2vec[sparse]>=0.12.1"
#
#   node ... evals/loop/dump-turns.ts --split dev                     (writes expansions/turns-dev.jsonl)
#   python3 evals/scripts/expand-turns.py t5|sparse --split dev       # needs torch (CPU) and transformers
#
# Writes evals/data/expansions/<mode>.jsonl ({h, q: [strings]}), appending, so a killed run resumes.
import json, os, re, sys
import torch

mode = sys.argv[1]
split = sys.argv[sys.argv.index("--split") + 1] if "--split" in sys.argv else "dev"
torch.set_num_threads(int(os.environ.get("THREADS", "1")))
root = os.path.join(os.path.dirname(__file__), "..", "data", "expansions")
out_path = os.path.join(root, f"{mode}.jsonl")
done = set()
if os.path.exists(out_path):
    for line in open(out_path):
        if line.strip(): done.add(json.loads(line)["h"])
todo = [json.loads(l) for l in open(os.path.join(root, f"turns-{split}.jsonl")) if l.strip()]
todo = [t for t in todo if t["h"] not in done]
# Similar lengths batched together: padding, not the model, was most of the time.
todo.sort(key=lambda t: len(t["text"]))
print(f"{len(done)} done, {len(todo)} to go", file=sys.stderr)
out = open(out_path, "a")
B = 32
MAXLEN = int(os.environ.get("MAXLEN", "128"))

if mode == "t5":
    from transformers import AutoTokenizer, AutoModelForSeq2SeqLM
    name = "doc2query/msmarco-t5-small-v1"
    tok = AutoTokenizer.from_pretrained(name)
    model = AutoModelForSeq2SeqLM.from_pretrained(name).eval()
    for i in range(0, len(todo), B):
        batch = todo[i:i + B]
        enc = tok([t["text"] for t in batch], max_length=256, truncation=True, padding=True, return_tensors="pt")
        with torch.no_grad():
            gen = model.generate(**enc, max_new_tokens=24, num_beams=3, num_return_sequences=3, do_sample=False)
        qs = tok.batch_decode(gen, skip_special_tokens=True)
        for j, t in enumerate(batch):
            out.write(json.dumps({"h": t["h"], "q": sorted(set(qs[3 * j:3 * j + 3]), key=qs[3 * j:3 * j + 3].index)}) + "\n")
        out.flush()
        if i % (B * 50) == 0: print(f"{i + len(batch)}/{len(todo)}", file=sys.stderr)
elif mode == "sparse":
    from transformers import AutoTokenizer, AutoModelForMaskedLM
    name = "opensearch-project/opensearch-neural-sparse-encoding-doc-v3-distill"
    tok = AutoTokenizer.from_pretrained(name)
    model = AutoModelForMaskedLM.from_pretrained(name).eval()
    vocab = {i: w for w, i in tok.get_vocab().items()}
    keep = torch.tensor([bool(re.fullmatch(r"[a-z]{3,}", vocab[i])) for i in range(len(vocab))])
    for i in range(0, len(todo), B):
        batch = todo[i:i + B]
        enc = tok([t["text"] for t in batch], max_length=MAXLEN, truncation=True, padding=True, return_tensors="pt")
        with torch.no_grad():
            logits = model(**enc).logits
        w = torch.log1p(torch.relu(logits)) * enc["attention_mask"].unsqueeze(-1)
        w = w.max(dim=1).values * keep
        for j, t in enumerate(batch):
            own = set(re.findall(r"[a-z]+", t["text"].lower()))
            vals, ids = w[j].topk(40)
            words = [vocab[int(k)] for v, k in zip(vals, ids) if float(v) > 0.5 and vocab[int(k)] not in own][:10]
            out.write(json.dumps({"h": t["h"], "q": words}) + "\n")
        out.flush()
        if i % (B * 50) == 0: print(f"{i + len(batch)}/{len(todo)}", file=sys.stderr)
elif mode == "shimmer":
    from model2vec.sparse import SparseStaticModel
    model = SparseStaticModel.from_pretrained("minishlab/shimmer")
    inv = {i: w for w, i in model.tokenizer.get_vocab().items()}
    for i in range(0, len(todo), 512):
        batch = todo[i:i + 512]
        D = model.encode_document([t["text"] for t in batch]).tocsr()
        for j, t in enumerate(batch):
            own = set(re.findall(r"[a-z]+", t["text"].lower()))
            row = D[j]
            pairs = sorted(zip(row.indices, row.data), key=lambda x: -x[1])
            words = [inv[int(c)] for c, v in pairs if v >= 0.3 and re.fullmatch(r"[a-z]{3,}", inv[int(c)]) and inv[int(c)] not in own][:10]
            out.write(json.dumps({"h": t["h"], "q": words}) + "\n")
        out.flush()
print("done", file=sys.stderr)
