// Fallback for an empty search_history: when the builder's gated retrieval comes back empty, would the best ungated
// units help? Free, dev slice only. Queries are model-style: each dev question as asked.
//   (1) answerable questions whose gated search is empty: how often the top 1/2/3 ungated units hold evidence.
//   (2) the should-be-empty tiers of empty-rate.ts: how often the fallback would fire, and the false inclusions it adds.
//
//   node --experimental-strip-types evals/loop/search-fallback.ts [--profile claude]

import { parseArgs } from "node:util";
import { PROFILES, profileByName, retrieveHistory, searchUnits, type Profile, type Session } from "@beep/core";
import { embedderFor } from "../src/embedder.ts";
import { loadLongMemEval, type Question } from "../src/longmemeval.ts";
import { buildProbes, DATA, devQuestions, isEvidenceUnit, loadTier1, TIER1_TIME, type TierName } from "./empty-rate.ts";

const { values } = parseArgs({ args: process.argv.slice(2), options: { profile: { type: "string" } } });
const profiles = values.profile ? [profileByName(values.profile)!] : (Object.values(PROFILES) as Profile[]);
const dev = devQuestions(loadLongMemEval(DATA));
const answerable = dev.filter((q) => !q.abstention);
const probes = buildProbes(dev, loadTier1(), { timePrompts: loadTier1(TIER1_TIME) });
const TIERS: TierName[] = ["tier1-off-history", "tier1t-time-phrases", "tier2-cross-history", "tier3-evidence-ablated"];
const K = [1, 2, 3];
const pct = (n: number, d: number) => (d ? `${((100 * n) / d).toFixed(1)}%` : "n/a");

/** The best ungated units, distinct by text, as the fallback would take them. */
function topUnits(history: Session[], query: string, profile: Profile, k: number) {
  const seen = new Set<string>();
  const out = [];
  for (const { hit } of searchUnits(history, query, profile.segmentTokens, undefined, 0, profile.stemmer, profile.gateKey).hits) {
    const key = hit.item.turns.map((t) => t.content).join("\n");
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(hit.item);
    if (out.length === k) break;
  }
  return out;
}

const lines: string[] = [];
for (const profile of profiles) {
  const embed = embedderFor(profile);
  const empty = (history: Session[], query: string) => retrieveHistory(history, query, profile, embed).segments.length === 0 && !retrieveHistory(history, query, profile, embed).pointers.length;
  // (1) Answerable questions.
  const misses = answerable.filter((q) => empty(q.sessions, q.question));
  const hold = (q: Question, k: number) => topUnits(q.sessions, q.question, profile, k).filter((u) => isEvidenceUnit(u, q.evidence)).length;
  const withEvidence = K.map((k) => misses.filter((q) => hold(q, k) > 0).length);
  const allEvidence = K.map((k) => misses.filter((q) => hold(q, k) >= q.evidence.turns.length).length);
  lines.push(
    `## ${profile.name}`,
    "",
    `Answerable dev questions whose gated search_history comes back empty: ${misses.length} of ${answerable.length}.`,
    "",
    "| Fallback size | Empty searches with some evidence in it | With every evidence turn's unit |",
    "| --- | --- | --- |",
    ...K.map((k, i) => `| top ${k} | ${withEvidence[i]} of ${misses.length} (${pct(withEvidence[i]!, misses.length)}) | ${allEvidence[i]} of ${misses.length} |`),
    "",
  );
  // (2) Should-be-empty tiers: every unit there is a false inclusion.
  lines.push("| Tier | Prompts | Gated search empty | Gated false inclusions / prompt | Added by top 1 / 2 / 3 fallback, per prompt |", "| --- | --- | --- | --- | --- |");
  for (const tier of TIERS) {
    const ps = probes.filter((p) => p.tier === tier);
    let fired = 0;
    let gatedUnits = 0;
    for (const p of ps) {
      const r = retrieveHistory(p.history, p.message, profile, embed);
      const n = r.segments.length + r.pointers.length;
      gatedUnits += n;
      if (!n) fired++;
    }
    const added = K.map((k) => (fired * k) / (ps.length || 1));
    lines.push(`| ${tier} | ${ps.length} | ${fired} (${pct(fired, ps.length)}) | ${(gatedUnits / (ps.length || 1)).toFixed(2)} | ${added.map((a) => a.toFixed(2)).join(" / ")} |`);
  }
  lines.push("");
}
console.log(lines.join("\n"));
