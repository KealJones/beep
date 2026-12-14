# Builds the "defined by" table for definition-weighted query expansion (profile.queryExpand.links): for each WordNet
# noun, verb and adjective, the words its definitions name, its synonyms and its direct kinds ("sibling" -> brother,
# sister; "weekend" -> friday, sunday). One way only: "sister" doesn't link to "brother", since its definition doesn't
# name it. Lowercased, single words only.
#
#   (cd evals/data && npm install --no-save --prefix wordnet wordnet-db@3.1.14)   # WordNet 3.1, MIT-wrapped
#   python3 evals/scripts/wordnet-links.py
#
# Writes evals/data/wordnet-links.json ({word: [linked words]}), read by evals/loop/query-expand.ts.
import json, os, re

root = os.path.join(os.path.dirname(__file__), "..", "data")
D = os.path.join(root, "wordnet", "node_modules", "wordnet-db", "dict")
STOP = set("a an the and or of to in on at by for with from as is are be been being that this which who whom whose it its his her their them they he she you your we our one ones any some such other another more most less least very usually especially often etc e g i e not no".split())

links: dict[str, set[str]] = {}
for pos in ["noun", "verb", "adj"]:
    data = open(os.path.join(D, f"data.{pos}"), encoding="utf8").read().split("\n")
    by_off = {}
    for line in data:
        if line and not line.startswith(" "):
            by_off[line.split(" ", 1)[0]] = line
    def parse(line: str):
        head, gloss = line.split("|", 1)
        p = head.split()
        n = int(p[3], 16)
        words = [p[4 + 2 * i].lower() for i in range(n)]
        i = 4 + 2 * n
        ptrs = [(p[i + 1 + 4 * k], p[i + 2 + 4 * k]) for k in range(int(p[i]))]
        # The definition only, not the quoted examples after it.
        definition = gloss.split(";")[0]
        return words, ptrs, definition
    for line in by_off.values():
        words, ptrs, definition = parse(line)
        named = {w for w in re.findall(r"[a-z]+", definition.lower()) if w not in STOP and len(w) > 2}
        kinds = set()
        for sym, off in ptrs:
            if sym in ("~", "~i") and off in by_off:
                kinds.update(parse(by_off[off])[0])
        for w in words:
            if "_" in w:
                continue
            out = links.setdefault(re.sub(r"\(.*\)$", "", w), set())
            out.update(x for x in named | kinds | set(words) if "_" not in x and x != w)

with open(os.path.join(root, "wordnet-links.json"), "w") as f:
    json.dump({w: sorted(v) for w, v in links.items() if v}, f)
print(len(links), "words;", "sibling ->", sorted(links.get("sibling", []))[:10], "| sister ->", sorted(links.get("sister", []))[:10])
