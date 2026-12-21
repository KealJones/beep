# Fits a reply adapter for potion-base-8M: a 256x256 matrix W so that a prompt's vector times W lands near the vector
# of the reply it got (ConveRT-style prompt -> reply, as a static linear map).
#
# Trained on OpenAssistant oasst1 (Apache-2.0): English prompter turns and their top-ranked assistant reply. Not on
# LongMemEval or BEAM, and not on ShareGPT or UltraChat (LongMemEval's haystacks come from them), so the eval can't leak.
#
#   curl -fL -o evals/data/oasst1-train.parquet \
#     https://huggingface.co/datasets/OpenAssistant/oasst1/resolve/main/data/train-00000-of-00001-b42a775f407cee45.parquet
#   python3 evals/scripts/fit-reply-adapter.py   # needs: pip install model2vec pandas pyarrow
#
# Writes evals/data/adapters/reply-potion-base-8M.json ({"epoch", "heldOutTop1", "W": 256 rows of 256}), read by evals/loop/reply-adapter.ts.
import json, os, sys
import numpy as np
import pandas as pd
from model2vec import StaticModel

root = os.path.join(os.path.dirname(__file__), "..")
data = os.path.join(root, "data")
df = pd.read_parquet(os.path.join(data, "oasst1-train.parquet"))
df = df[(df.lang == "en") & (~df.deleted)]
by_id = df.set_index("message_id")
replies = df[(df.role == "assistant") & (df["rank"] == 0)]
pairs = [(by_id.loc[r.parent_id].text, r.text) for r in replies.itertuples() if r.parent_id in by_id.index and by_id.loc[r.parent_id].role == "prompter"]
print(f"{len(pairs)} prompt -> reply pairs", file=sys.stderr)

model = StaticModel.from_pretrained(os.path.join(data, "models", "potion-base-8M"))
def emb(texts):
    v = model.encode(list(texts)).astype(np.float64)
    return v / np.maximum(np.linalg.norm(v, axis=1, keepdims=True), 1e-9)
X, Y = emb(p for p, _ in pairs), emb(r for _, r in pairs)

# Contrastive, like Chroma's query adapters: W starts at the identity and learns, with in-batch negatives (InfoNCE),
# to rank each prompt's own reply first. Ridge regression on the vectors (tried first) pulled every prompt toward the
# average reply: top-1 fell from 0.60 to 0.49. The last 1,000 pairs (shuffled) are held out to pick the step count.
rng = np.random.default_rng(0)
order = rng.permutation(len(pairs))
test, train = order[:1000], order[1000:]
def top1(W):
    q = X[test] @ W
    q /= np.linalg.norm(q, axis=1, keepdims=True)
    return float(np.mean(np.argmax(q @ Y[test].T, axis=1) == np.arange(len(test))))
d, tau, lr, decay, batch = X.shape[1], 0.05, 5e-4, 1e-3, 256
W, I = np.eye(d), np.eye(d)
m, v = np.zeros_like(W), np.zeros_like(W)
best = (top1(I), 0, I.copy())
print(f"identity: reply top-1 {best[0]:.3f}", file=sys.stderr)
step = 0
for epoch in range(1, 31):
    for b in np.array_split(rng.permutation(train), len(train) // batch):
        x, y = X[b], Y[b]
        logits = (x @ W) @ y.T / tau
        p = np.exp(logits - logits.max(axis=1, keepdims=True)); p /= p.sum(axis=1, keepdims=True)
        g = x.T @ ((p - np.eye(len(b))) @ y) / (tau * len(b)) + decay * (W - I)
        step += 1
        m = 0.9 * m + 0.1 * g; v = 0.999 * v + 0.001 * g * g
        W -= lr * (m / (1 - 0.9**step)) / (np.sqrt(v / (1 - 0.999**step)) + 1e-8)
    acc = top1(W)
    if acc > best[0]: best = (acc, epoch, W.copy())
    if epoch % 5 == 0: print(f"epoch {epoch}: reply top-1 {acc:.3f}", file=sys.stderr)
acc, epoch, W = best
print(f"kept epoch {epoch}: reply top-1 {acc:.3f}", file=sys.stderr)
os.makedirs(os.path.join(data, "adapters"), exist_ok=True)
with open(os.path.join(data, "adapters", "reply-potion-base-8M.json"), "w") as f:
    json.dump({"epoch": epoch, "heldOutTop1": acc, "pairs": len(pairs), "W": np.round(W, 6).tolist()}, f)
print("wrote adapter", file=sys.stderr)
