// Reply adapter (evals/scripts/fit-reply-adapter.py): does turning the message's Potion vector toward "where its reply
// would land" rank evidence turns higher? For each answerable question, every user turn ranked by:
//   whole    cosine(message, turn)                                   what embedRecall ships
//   adapter  cosine(message × W, turn)
//   blend    cosine(norm(message) + norm(message × W), turn)
// and the evidence user turns counted in the top k: a ranking check, no floor, no BM25. With --packet, the real builder
// instead, the blend embedding the message for embedding recall only (BuildPacketInput.embedQuery): all-evidence
// recall on answerable questions and, on dev, false inclusions on the should-be-empty tiers. Not in the app.
//
//   python3 evals/scripts/fit-reply-adapter.py   (once)
//   node --max-old-space-size=12288 --experimental-strip-types --no-warnings evals/loop/reply-adapter.ts [--split held-out] [--k 5] [--packet]

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { buildPacket, cosine, PROFILES, type Profile } from "@beep/core";
import { headlineHeldOut } from "../src/cli.ts";
import { embedderFor } from "../src/embedder.ts";
import { loadLongMemEval } from "../src/longmemeval.ts";
import { packetRecall } from "../src/recall.ts";
import { buildProbes, DATA, devQuestions, loadTier1, runProbe, summarize, TIER1_TIME } from "./empty-rate.ts";

const { values } = parseArgs({ options: { k: { type: "string", default: "5" }, split: { type: "string", default: "dev" }, packet: { type: "boolean", default: false } } });
const K = Number(values.k);
const embed = embedderFor(PROFILES.claude)!;
const { W } = JSON.parse(readFileSync(join(import.meta.dirname, "../data/adapters/reply-potion-base-8M.json"), "utf8")) as { W: number[][] };

const norm = (v: Float32Array) => {
  const n = Math.hypot(...v) || 1;
  return v.map((x) => x / n);
};
/** Row vector times W. */
export function adapt(q: Float32Array, w: number[][] = W): Float32Array {
  const out = new Float32Array(w[0]!.length);
  for (let i = 0; i < q.length; i++) for (let j = 0; j < out.length; j++) out[j]! += q[i]! * w[i]![j]!;
  return norm(out);
}

const all = loadLongMemEval(DATA);
const dev = devQuestions(all);
const questions = (values.split === "held-out" ? headlineHeldOut(all, dev).questions : dev).filter((q) => q.evidence.turns.length);
const blend = (text: string) => {
  const m = embed(text);
  const a = adapt(m);
  return norm(m.map((x, i) => x + a[i]!));
};
if (values.packet) {
  const probes = values.split === "dev" ? buildProbes(dev, loadTier1(), { timePrompts: loadTier1(TIER1_TIME) }).filter((p) => /^tier[123]/.test(p.tier)) : [];
  console.log(`# Reply adapter in the packet, ${values.split}: ${questions.length} answerable questions${probes.length ? `, ${probes.length} should-be-empty prompts` : ""}\n`);
  console.log("| Profile | Recall query | All evidence | Gained | Lost | Mean tokens | Tier 1 FI | Tier 1t FI | Tier 2 FI | Tier 3 FI |");
  console.log("| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |");
  for (const profile of [PROFILES.claude, PROFILES.smallLocal] as Profile[]) {
    const pe = embedderFor(profile)!;
    let before: boolean[] = [];
    for (const embedQuery of [undefined, blend]) {
      console.error(`${profile.name} ${embedQuery ? "blend" : "whole"}`);
      const build = (history: typeof dev[number]["sessions"], message: string, current?: string) => buildPacket({ history, message, profile, currentSessionId: current, embed: pe, embedQuery });
      const rows = questions.map((q) => {
        const p = build(q.sessions, q.question, q.current);
        return { ok: packetRecall(q, p, profile.segmentTokens).complete, tokens: p.tokens };
      });
      if (!embedQuery) before = rows.map((r) => r.ok);
      const tiers = probes.length ? summarize(probes.map((p) => runProbe(p, profile, (x) => build(x.history, x.message)))) : [];
      const fi = (t: string) => tiers.find((r) => r.tier === t)?.falseInclusions.toFixed(2) ?? "–";
      const ok = rows.filter((r) => r.ok).length;
      console.log(`| ${profile.name} | ${embedQuery ? "blend" : "whole (shipped)"} | ${((100 * ok) / rows.length).toFixed(1)}% | ${rows.filter((r, i) => r.ok && !before[i]).length} | ${rows.filter((r, i) => !r.ok && before[i]).length} | ${Math.round(rows.reduce((a, r) => a + r.tokens, 0) / rows.length)} | ${fi("tier1-off-history")} | ${fi("tier1t-time-phrases")} | ${fi("tier2-cross-history")} | ${fi("tier3-evidence-ablated")} |`);
    }
  }
  process.exit(0);
}
const MODES = ["whole", "adapter", "blend"] as const;
const found = { whole: 0, adapter: 0, blend: 0 };
let total = 0;
for (const [n, q] of questions.entries()) {
  if (n % 25 === 0) console.error(`${n}/${questions.length}`);
  const turns = q.sessions.flatMap((s) => s.turns.flatMap((t, i) => (t.role === "user" ? [{ key: `${s.id}#${i}`, v: embed(t.content) }] : [])));
  const evidence = new Set(q.evidence.turns.filter((k) => turns.some((t) => t.key === k)));
  if (!evidence.size) continue;
  total += evidence.size;
  const m = embed(q.question);
  const a = adapt(m);
  const query = { whole: m, adapter: a, blend: norm(m.map((x, i) => x + a[i]!)) };
  for (const mode of MODES) {
    const top = turns.map((t) => ({ key: t.key, s: cosine(query[mode], t.v) })).sort((x, y) => y.s - x.s).slice(0, K);
    found[mode] += top.filter((t) => evidence.has(t.key)).length;
  }
}
console.log(`# Reply adapter, ${values.split}: ${questions.length} answerable questions, ${total} evidence user turns, top ${K}\n`);
console.log("| Query vector | Evidence turns in top k |\n| --- | ---: |");
for (const mode of MODES) console.log(`| ${mode} | ${found[mode]} (${((100 * found[mode]) / total).toFixed(1)}%) |`);
