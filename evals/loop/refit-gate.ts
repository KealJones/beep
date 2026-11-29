// Refits the unit gate on LongMemEval dev plus one half of your own chats, so the gate stops learning that only user
// turns hold evidence (95% of LongMemEval's do; far fewer of yours). Prints weights to try in packet-lab as a variant's
// unitWeights, then checked on the other half. Free, no model calls.
//
//   node --experimental-strip-types evals/loop/refit-gate.ts --own evals/data/chat-questions-lme.json --half A [--pieces maxrank] [--own-weight 1] [--lambda 0.01]

import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { PROFILES, unitProbability, type Profile } from "@beep/core";
import { loadLongMemEval } from "../src/longmemeval.ts";
import { buildProbes, DATA, devQuestions, isEvidenceUnit, loadTier1, type Probe } from "./empty-rate.ts";
import { auroc, candidates, fitLogistic, type Sample } from "./fit-gate.ts";
import { halfOf } from "./packet-lab.ts";

const { values } = parseArgs({
  options: { own: { type: "string" }, half: { type: "string", default: "A" }, pieces: { type: "string", default: "fuse" }, "own-weight": { type: "string", default: "1" }, lambda: { type: "string", default: "0.01" } },
});
const profile: Profile = { ...PROFILES.claude, pieces: values.pieces as Profile["pieces"] };

/** Samples from probes, weighted so each tier counts about as much as the answerable set, the set summing to `total`. */
function samplesOf(probes: Probe[], source: string, total: number): (Sample & { source: string })[] {
  const count = (t: string) => probes.filter((p) => p.tier === t).length;
  const n = count("answerable");
  const tierWeight = (t: string) => (t === "answerable" ? 1 : Math.min(1, n / count(t)));
  const out: (Sample & { source: string })[] = [];
  for (const p of probes) for (const c of candidates(p, profile)) out.push({ x: c.features, y: p.tier === "answerable" && isEvidenceUnit(c.hit.item, p.evidence!) ? 1 : 0, w: tierWeight(p.tier), group: p.tier, source });
  const sum = out.reduce((a, s) => a + s.w, 0) || 1;
  for (const s of out) s.w *= total / sum;
  return out;
}

const tier1 = loadTier1();
const lmeProbes = buildProbes(devQuestions(loadLongMemEval(DATA)), tier1).filter((p) => p.tier !== "tier4-abstention");
const raw = JSON.parse(readFileSync(values.own!, "utf8")) as { question_id: string; haystack_session_ids: string[] }[];
const chatOf = new Map(raw.map((r) => [r.question_id, r.haystack_session_ids[0]!]));
const own = loadLongMemEval(values.own!).filter((q) => halfOf(chatOf.get(q.id)!) === values.half);
const ownProbes = buildProbes(own, tier1, { tier1Histories: 8 }).filter((p) => p.tier !== "tier4-abstention");

const lme = samplesOf(lmeProbes, "lme", 1000);
const mine = samplesOf(ownProbes, "own", 1000 * Number(values["own-weight"]));
const all = [...lme, ...mine];
const weights = fitLogistic(all, Number(values.lambda));
const lmeOnly = fitLogistic(lme, Number(values.lambda));
const score = (set: Sample[], w: number[]) => auroc(set.map((s) => unitProbability(s.x, w)), set.map((s) => s.y)).toFixed(3);
console.log(`pieces ${values.pieces}: ${lme.length} LongMemEval candidates (${lme.filter((s) => s.y).length} evidence), ${mine.length} own half ${values.half} (${mine.filter((s) => s.y).length} evidence)`);
console.log(`in-sample AUROC, joint fit: LongMemEval ${score(lme, weights)}, own ${score(mine, weights)}; LongMemEval-only fit: ${score(lme, lmeOnly)}, own ${score(mine, lmeOnly)}`);
console.log(JSON.stringify(weights.map((w) => +w.toFixed(4))));
