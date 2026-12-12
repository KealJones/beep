// The vocabulary-gap sweep: every fast, deterministic way tried to let "do I have a pet?" reach "took Biscuit to the
// vet", on the real builder, in one process so the embedder's cache is shared. Per variant: all-evidence recall on
// answerable questions, gained/lost against the shipped profile, mean packet tokens and, on dev, false inclusions on
// the should-be-empty tiers (empty-rate.ts). Free unless a variant reads doc2query's cache (doc2query.ts gen made it).
// None of these is in the app.
//
//   node --max-old-space-size=6144 --experimental-strip-types --no-warnings evals/loop/gap-sweep.ts [--split held-out] [--profile small-local] [--only a,b] [--data file --ids slice]

import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { buildPacket, cosine, profileByName, type Embed, type Profile, type Session } from "@beep/core";
import { headlineHeldOut } from "../src/cli.ts";
import { embedderFor } from "../src/embedder.ts";
import { loadLongMemEval } from "../src/longmemeval.ts";
import { packetRecall } from "../src/recall.ts";
import { buildProbes, DATA, devQuestions, loadTier1, runProbe, summarize, TIER1_TIME } from "./empty-rate.ts";

const { values } = parseArgs({ options: { split: { type: "string", default: "dev" }, profile: { type: "string", default: "claude" }, only: { type: "string" }, data: { type: "string" }, ids: { type: "string" } } });
const base = profileByName(values.profile!)!;
const embed = embedderFor(base)!;
const all = loadLongMemEval(values.data ?? DATA);
const dev = devQuestions(all);
// --ids takes a slice file of question ids, for running a cut of a dataset too big to load whole (LongMemEval_M).
const questions = (values.ids ? devQuestions(all, values.ids) : values.split === "held-out" ? headlineHeldOut(all, dev).questions : dev).filter((q) => q.evidence.turns.length);
const probes = values.split === "dev" ? buildProbes(dev, loadTier1(), { timePrompts: loadTier1(TIER1_TIME) }).filter((p) => /^tier[123]/.test(p.tier)) : [];
const data = (f: string) => join(import.meta.dirname, "../data", f);

const norm = (v: Float32Array) => {
  const n = Math.hypot(...v) || 1;
  return v.map((x) => x / n);
};

// Category tags: a turn gets the few life-category words Potion puts it closest to, appended to its text, and so
// does the message, so "siblings" and "my sister's birthday" can both carry "family". 40 words, not a dictionary.
const CATEGORIES = "family relative parent child sibling partner friend pet animal home house job work career school study health doctor fitness exercise food cooking restaurant travel trip vacation money shopping purchase car hobby music sport game movie book art wedding birthday holiday event".split(" ");
const catVecs = CATEGORIES.map((c) => [c, embed(c)] as const);
const tagMemo = new Map<string, string[]>();
const tagsOf = (text: string, floor: number) => {
  const key = `${floor}\u0000${text}`;
  let t = tagMemo.get(key);
  if (!t) {
    const v = embed(text);
    t = catVecs.map(([c, cv]) => [c, cosine(v, cv)] as const).filter(([, s]) => s >= floor).sort((a, b) => b[1] - a[1]).slice(0, 2).map(([c]) => c);
    tagMemo.set(key, t);
  }
  return t;
};
const tag = (text: string, floor: number) => {
  const t = tagsOf(text, floor);
  return t.length ? `${text}\n(about: ${t.join(", ")})` : text;
};

// doc2query (doc2query.ts gen): the questions a user turn answers, after its own words.
const d2qPath = data("doc2query/haiku.jsonl");
const d2q = new Map<string, string[]>();
if (existsSync(d2qPath)) for (const line of readFileSync(d2qPath, "utf8").split("\n")) if (line.trim()) {
  const { h, q } = JSON.parse(line) as { h: string; q: string[] };
  d2q.set(h, q);
}
const sha1 = (t: string) => createHash("sha1").update(t).digest("hex");
const withQuestions = (content: string) => {
  const qs = d2q.get(sha1(content));
  return qs?.length ? `${content}\n(Answers: ${qs.join(" / ")})` : content;
};

// Local expansion models (expand-turns.py): learned-sparse expansion words or T5 doc2query questions per user turn.
const expansions = new Map<string, Map<string, string[]>>();
const expansionsOf = (name: string) => {
  let m = expansions.get(name);
  if (!m) {
    m = new Map();
    const path = data(`expansions/${name}.jsonl`);
    if (existsSync(path)) for (const line of readFileSync(path, "utf8").split("\n")) if (line.trim()) {
      const { h, q } = JSON.parse(line) as { h: string; q: string[] };
      m.set(h, q);
    }
    expansions.set(name, m);
  }
  return m;
};
const withExpansion = (name: string, n: number) => (content: string) => {
  const q = expansionsOf(name).get(sha1(content))?.slice(0, n);
  return q?.length ? `${content}\n(${q.join(name === "t5" ? " / " : " ")})` : content;
};
const needsExpansion = (name: string) => () => (expansionsOf(name).size ? undefined : `no expansions/${name}.jsonl`);

// Reply adapter (fit-reply-adapter.py), as reply-adapter.ts --packet uses it.
const adapterPath = data("adapters/reply-potion-base-8M.json");
const W = existsSync(adapterPath) ? (JSON.parse(readFileSync(adapterPath, "utf8")) as { W: number[][] }).W : undefined;
const blend: Embed = (text) => {
  const m = embed(text);
  const a = new Float32Array(m.length);
  for (let i = 0; i < m.length; i++) for (let j = 0; j < a.length; j++) a[j]! += m[i]! * W![i]![j]!;
  const an = norm(a);
  return norm(m.map((x, i) => x + an[i]!));
};

// Aliases: "my sister Emily", "my dog Max" in the history tie a relation word to a name, so a message naming one also
// searches the other; "pet" and "family" reach the relation words under them. A 40-word relation list, nothing more.
const GROUPS: Record<string, string[]> = {
  family: ["mom", "mother", "dad", "father", "sister", "brother", "grandma", "grandmother", "grandpa", "grandfather", "cousin", "aunt", "uncle", "wife", "husband", "son", "daughter", "niece", "nephew", "parents", "kids"],
  siblings: ["sister", "brother"],
  sibling: ["sister", "brother"],
  parents: ["mom", "mother", "dad", "father"],
  pet: ["dog", "cat", "puppy", "kitten", "fish", "hamster", "rabbit", "bird", "parrot", "turtle"],
  pets: ["dog", "cat", "puppy", "kitten", "fish", "hamster", "rabbit", "bird", "parrot", "turtle"],
};
const RELATIONS = [...new Set([...Object.values(GROUPS).flat(), "friend", "boss", "coworker", "colleague", "roommate", "neighbor", "partner", "girlfriend", "boyfriend"])];
const NAMED = new RegExp(`\\b[Mm]y (${RELATIONS.join("|")}),? ([A-Z][a-z]+)`, "g");
const aliasMemo = new WeakMap<Session[], Map<string, Set<string>>>();
function aliases(history: Session[]) {
  let map = aliasMemo.get(history);
  if (map) return map;
  map = new Map();
  for (const s of history) for (const t of s.turns) if (t.role === "user") for (const [, rel, name] of t.content.matchAll(NAMED)) {
    for (const [a, b] of [[rel!.toLowerCase(), name!], [name!.toLowerCase(), rel!]]) map.set(a!, (map.get(a!) ?? new Set()).add(b!));
  }
  aliasMemo.set(history, map);
  return map;
}
const withAliases = (m: string, history: Session[]) => {
  const map = aliases(history);
  const words = m.toLowerCase().split(/[^a-z]+/).filter(Boolean);
  const add = new Set<string>();
  for (const w of words) {
    const below = GROUPS[w] ?? [];
    for (const r of [w, ...below]) {
      if (below.includes(r)) add.add(r);
      for (const x of map.get(r) ?? []) add.add(x);
    }
  }
  for (const w of words) add.delete(w);
  return add.size ? `${m} (${[...add].join(" ")})` : m;
};

interface Variant {
  profile?: Partial<Profile>;
  turns?: (content: string) => string;
  message?: (m: string, history: Session[]) => string;
  embedQuery?: Embed;
  /** Extra words for the keyword indexes only (BuildPacketInput.indexTurn); the shown and embedded text stays the turn's own. */
  indexTurn?: (content: string) => string;
  needs?: () => string | undefined;
}
const EXP = { floor: 0.6, k: 5 };
const VARIANTS: Record<string, Variant> = {
  shipped: {},
  exp: { profile: { queryExpand: EXP } },
  "exp-w0.5": { profile: { queryExpand: { ...EXP, weight: 0.5 } } },
  "exp-w0.3": { profile: { queryExpand: { ...EXP, weight: 0.3 } } },
  "exp-w0.5-plainbar": { profile: { queryExpand: { ...EXP, weight: 0.5, plainBar: true } } },
  "exp-w0.5-plainbar+sparse-10-bm25": { profile: { queryExpand: { ...EXP, weight: 0.5, plainBar: true } }, indexTurn: withExpansion("sparse", 10), needs: needsExpansion("sparse") },
  "exp-w0.5+sparse-10-bm25": { profile: { queryExpand: { ...EXP, weight: 0.5 } }, indexTurn: withExpansion("sparse", 10), needs: needsExpansion("sparse") },
  "rel-gate0.1": { profile: { relGate: 0.1 } },
  "rel-gate0.3": { profile: { relGate: 0.3 } },
  "rel-sim0.7": { profile: { relSim: 0.7 } },
  "rel-sim0.8": { profile: { relSim: 0.8 } },
  "exp-w0.5+rel-gate0.1": { profile: { queryExpand: { ...EXP, weight: 0.5 }, relGate: 0.1 } },
  "exp-w0.5+rel-gate0.3": { profile: { queryExpand: { ...EXP, weight: 0.5 }, relGate: 0.3 } },
  "exp-w0.5+rel-sim0.7": { profile: { queryExpand: { ...EXP, weight: 0.5 }, relSim: 0.7 } },
  "sparse-10-bm25+alias+rel-gate0.3": { indexTurn: withExpansion("sparse", 10), message: (m, h) => withAliases(m, h), profile: { relGate: 0.3 }, needs: needsExpansion("sparse") },
  "gap-cut0.5": { profile: { gapCut: 0.5 } },
  "gap-cut0.3": { profile: { gapCut: 0.3 } },
  "exp-w0.5+gap-cut0.5": { profile: { queryExpand: { ...EXP, weight: 0.5 }, gapCut: 0.5 } },
  "exp-w0.5+gap-cut0.3": { profile: { queryExpand: { ...EXP, weight: 0.5 }, gapCut: 0.3 } },
  "shimmer-10-bm25": { indexTurn: withExpansion("shimmer", 10), needs: needsExpansion("shimmer") },
  "shimmer-10-bm25+alias": { indexTurn: withExpansion("shimmer", 10), message: (m, h) => withAliases(m, h), needs: needsExpansion("shimmer") },
  "exp-w0.5+shimmer-10-bm25": { profile: { queryExpand: { ...EXP, weight: 0.5 } }, indexTurn: withExpansion("shimmer", 10), needs: needsExpansion("shimmer") },
  "d2q-bm25+shimmer-10-bm25": { indexTurn: (c) => withExpansion("shimmer", 10)(withQuestions(c)), needs: () => (d2q.size && expansionsOf("shimmer").size ? undefined : "no doc2query or shimmer cache") },
  "exp-rare": { profile: { queryExpand: { ...EXP, maxDf: 0.01 } } },
  "exp-rare-w0.5": { profile: { queryExpand: { ...EXP, maxDf: 0.01, weight: 0.5 } } },
  "exp-plainbar": { profile: { queryExpand: { ...EXP, plainBar: true } } },
  "exp-rare-plainbar": { profile: { queryExpand: { ...EXP, maxDf: 0.01, plainBar: true } } },
  "exp-rare-0.5k10": { profile: { queryExpand: { floor: 0.5, k: 10, maxDf: 0.01 } } },
  prf: { profile: { searchExtras: { prf: { docs: 2, terms: 5, weight: 0.3 } } } },
  "prf-lite": { profile: { searchExtras: { prf: { docs: 1, terms: 3, weight: 0.2 } } } },
  "cos-list": { profile: { searchExtras: { embedList: { k: 20 } } } },
  "cos-list+exp-rare": { profile: { queryExpand: { ...EXP, maxDf: 0.01 }, searchExtras: { embedList: { k: 20 } } } },
  "tags-0.35": { turns: (c) => tag(c, 0.35), message: (m) => tag(m, 0.35) },
  "tags-0.45": { turns: (c) => tag(c, 0.45), message: (m) => tag(m, 0.45) },
  d2q: { turns: withQuestions, needs: () => (d2q.size ? undefined : "no doc2query cache") },
  "d2q+exp-rare": { turns: withQuestions, profile: { queryExpand: { ...EXP, maxDf: 0.01 } }, needs: () => (d2q.size ? undefined : "no doc2query cache") },
  "sparse-10": { turns: withExpansion("sparse", 10), needs: needsExpansion("sparse") },
  "sparse-5": { turns: withExpansion("sparse", 5), needs: needsExpansion("sparse") },
  "sparse-5+alias": { turns: withExpansion("sparse", 5), message: (m, h) => withAliases(m, h), needs: needsExpansion("sparse") },
  t5: { turns: withExpansion("t5", 3), needs: needsExpansion("t5") },
  "sparse-5-bm25": { indexTurn: withExpansion("sparse", 5), needs: needsExpansion("sparse") },
  "sparse-10-bm25": { indexTurn: withExpansion("sparse", 10), needs: needsExpansion("sparse") },
  "sparse-10-bm25+alias": { indexTurn: withExpansion("sparse", 10), message: (m, h) => withAliases(m, h), needs: needsExpansion("sparse") },
  "tags-0.35-bm25": { indexTurn: (c) => tag(c, 0.35) },
  "d2q-bm25": { indexTurn: withQuestions, needs: () => (d2q.size ? undefined : "no doc2query cache") },
  "t5-bm25": { indexTurn: withExpansion("t5", 3), needs: needsExpansion("t5") },
  alias: { message: withAliases },
  "alias+exp-rare": { message: withAliases, profile: { queryExpand: { ...EXP, maxDf: 0.01 } } },
  "adapter-floor0.35": { embedQuery: blend, profile: { embedRecall: base.embedRecall && { ...base.embedRecall, floor: 0.35 } }, needs: () => (W ? undefined : "no adapter") },
};

const names = values.only ? values.only.split(",") : Object.keys(VARIANTS);
console.log(`# Vocabulary-gap sweep, ${base.name}, ${values.split}: ${questions.length} answerable questions${probes.length ? `, ${probes.length} should-be-empty prompts` : ""}\n`);
console.log("| Variant | All evidence | Gained | Lost | Mean tokens | Tier 1 FI | Tier 1t FI | Tier 2 FI | Tier 3 FI |");
console.log("| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |");
let before: boolean[] | undefined;
for (const name of names) {
  const v = VARIANTS[name];
  if (!v) throw new Error(`No variant ${name}. Variants: ${Object.keys(VARIANTS).join(", ")}`);
  const missing = v.needs?.();
  if (missing) {
    console.log(`| ${name} | skipped: ${missing} | | | | | | | |`);
    continue;
  }
  console.error(`${name}`);
  const profile: Profile = { ...base, ...v.profile };
  const history = (s: Session[]) => (v.turns ? s.map((x) => ({ ...x, turns: x.turns.map((t) => (t.role === "user" ? { ...t, content: v.turns!(t.content) } : t)) })) : s);
  const build = (h: Session[], m: string, current?: string) => buildPacket({ history: history(h), message: v.message ? v.message(m, h) : m, profile, currentSessionId: current, embed, embedQuery: v.embedQuery, indexTurn: v.indexTurn });
  const rows = questions.map((q) => {
    const p = build(q.sessions, q.question, q.current);
    return { ok: packetRecall(q, p, profile.segmentTokens).complete, tokens: p.tokens };
  });
  if (!before) before = rows.map((r) => r.ok);
  const tiers = probes.length ? summarize(probes.map((p) => runProbe(p, profile, (x) => build(x.history, x.message)))) : [];
  const fi = (t: string) => tiers.find((r) => r.tier === t)?.falseInclusions.toFixed(2) ?? "–";
  const ok = rows.filter((r) => r.ok).length;
  // Which questions moved, on stderr, so a gain can be read and not just counted.
  questions.forEach((q, i) => {
    if (rows[i]!.ok !== before![i]) console.error(`${rows[i]!.ok ? "GAINED" : "LOST"} ${name}: [${q.type}] ${q.question}`);
  });
  console.log(`| ${name} | ${((100 * ok) / rows.length).toFixed(1)}% | ${rows.filter((r, i) => r.ok && !before![i]).length} | ${rows.filter((r, i) => !r.ok && before![i]).length} | ${Math.round(rows.reduce((a, r) => a + r.tokens, 0) / rows.length)} | ${fi("tier1-off-history")} | ${fi("tier1t-time-phrases")} | ${fi("tier2-cross-history")} | ${fi("tier3-evidence-ablated")} |`);
}
