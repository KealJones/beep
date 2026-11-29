# Note writer: turns each exchange into standalone bullet notes with a small model on llama-server, temperature 0.
# Input is export-exchanges.ts's JSONL {id, text}; output JSONL {id, notes, secs, in, out, chunks} feeds packet-lab --gists.
# Resumes: ids already in --out are skipped. On a 4-vCPU box with --threads 4 and --parallel 1 the secs column is what
# one GitHub Actions run per new exchange would spend.
#
#   python3 evals/loop/note-writer.py --server llama-server --model M.gguf --in ex.jsonl --out notes.jsonl [--style plain|extract] [--think-off] [--threads 4] [--parallel 1] [--ngl 0]
import argparse, json, os, subprocess, threading, time, urllib.request
from concurrent.futures import ThreadPoolExecutor

ap = argparse.ArgumentParser()
for flag, default in [("--server", "llama-server"), ("--model", None), ("--in", None), ("--out", None), ("--port", "8190"), ("--threads", "4"), ("--style", "plain"), ("--ngl", "0"), ("--ctx", "8192")]:
    ap.add_argument(flag, default=default)
ap.add_argument("--parallel", type=int, default=1)
ap.add_argument("--limit", type=int, default=0)
ap.add_argument("--shot", action="store_true", help="add the one worked example (small models copy it into their notes)")
ap.add_argument("--think-off", action="store_true", help="prefill an empty think block (LFM3)")
a = ap.parse_args()

RULES = (
    "Keep every fact, number, name, date, decision, preference, plan, request and answer from both the user and the assistant. "
    "Each note must make sense alone: replace pronouns and vague words (it, that, this, they) with what they mean. "
    "Start each note with who it comes from: 'User' for the user's own facts, wishes and questions, 'Assistant' for what the assistant said or suggested. "
    "Do not add anything that is not in the exchange. Skip greetings and filler."
)
SHOT_IN = ("User: hey so for the trip next month im thinking we skip the hotel and do the cabin instead, its $140 a night\n\n"
           "Assistant: The cabin works. At $140 a night for 3 nights that's $420, about $60 less than the hotel. Want me to check if it allows dogs?")
SHOT_NOTES = ["User plans a trip next month.", "User wants to stay at the cabin instead of the hotel.", "User says the cabin costs $140 a night.",
              "Assistant said 3 nights at the cabin cost $420, about $60 less than the hotel.", "Assistant offered to check whether the cabin allows dogs."]
if a.style == "extract":
    SYSTEM = ("Identify every fact in the chat exchange and present it as JSON with this schema:\n"
              '{"notes": ["one standalone fact as a short sentence", ...]}\n' + RULES)
    SHOT_OUT = json.dumps({"notes": SHOT_NOTES})
else:
    SYSTEM = "You turn one chat exchange into notes for a memory system: short bullet notes, one fact per line, each starting with '- '. " + RULES
    SHOT_OUT = "\n".join("- " + n for n in SHOT_NOTES)
CHUNK = 12000  # characters, about 3K tokens

log = open(a.out + ".server.log", "w")
server = subprocess.Popen([a.server, "-m", a.model, "--port", a.port, "-t", a.threads, "-c", str(int(a.ctx) * a.parallel), "-np", str(a.parallel),
                           "-ngl", a.ngl, "--no-webui"], stdout=log, stderr=subprocess.STDOUT)

def post(path, body):
    req = urllib.request.Request(f"http://127.0.0.1:{a.port}{path}", json.dumps(body).encode(), {"Content-Type": "application/json"})
    return json.load(urllib.request.urlopen(req, timeout=1800))

for _ in range(600):
    try:
        urllib.request.urlopen(f"http://127.0.0.1:{a.port}/health").read(); break
    except Exception: time.sleep(1)

def ask(text):
    shot = [{"role": "user", "content": "Exchange:\n\n" + SHOT_IN}, {"role": "assistant", "content": SHOT_OUT}] if a.shot else []
    messages = [{"role": "system", "content": SYSTEM}, *shot, {"role": "user", "content": "Exchange:\n\n" + text}]
    prompt = post("/apply-template", {"messages": messages})["prompt"]
    if a.think_off: prompt += "<think>\n\n</think>\n\n"
    r = post("/completion", {"prompt": prompt, "temperature": 0, "n_predict": 1024, "cache_prompt": True})
    out = r["content"].strip()
    if a.style == "extract":
        try: out = "\n".join("- " + str(n) for n in json.loads(out[out.find("{"): out.rfind("}") + 1])["notes"])
        except Exception: pass
    return out, r.get("tokens_evaluated", 0), r.get("tokens_predicted", 0)

def one(ex):
    text = ex["text"]
    head = text[: text.find("\n\nAssistant: ")] if text.startswith("User: ") else ""
    chunks = [text[i:i + CHUNK] for i in range(0, len(text), CHUNK)]
    t, notes, pin, pout = time.time(), [], 0, 0
    for i, c in enumerate(chunks):
        if i and head: c = head[:1500] + "\n\n(continued) " + c
        n, x, y = ask(c)
        notes.append(n); pin += x; pout += y
    return {"id": ex["id"], "notes": "\n".join(notes), "secs": round(time.time() - t, 2), "in": pin, "out": pout, "chunks": len(chunks)}

done = {json.loads(l)["id"] for l in open(a.out) if l.strip()} if os.path.exists(a.out) else set()
todo = [ex for ex in map(json.loads, open(getattr(a, "in"))) if ex["id"] not in done]
if a.limit: todo = todo[: a.limit]
lock = threading.Lock()
with open(a.out, "a") as f, ThreadPoolExecutor(a.parallel) as pool:
    for row in pool.map(one, todo):
        with lock: f.write(json.dumps(row) + "\n"); f.flush()
server.terminate()
