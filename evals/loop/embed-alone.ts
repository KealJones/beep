// Embedding recall when the words found nothing (profile.embedRecall.alone): should the static-embedder sweep also run
// when the BM25 units come back empty, so "do I have a pet?" can reach "took the dog to the vet"? The real builder with
// `alone` off and at a few k and floor settings: all-evidence recall on answerable questions, and what it lets in on
// prompts that should stay empty (empty-rate.ts tiers 1-3). Free, no model calls.
//
//   node --max-old-space-size=8192 --experimental-strip-types --no-warnings evals/loop/embed-alone.ts [--split held-out]

import { parseArgs } from "node:util";
import { buildPacket, PROFILES, type Profile } from "@beep/core";
import { headlineHeldOut } from "../src/cli.ts";
import { embedderFor } from "../src/embedder.ts";
import { loadLongMemEval } from "../src/longmemeval.ts";
import { packetRecall } from "../src/recall.ts";
import { buildProbes, DATA, devQuestions, loadTier1, scoreProfile, TIER1_TIME } from "./empty-rate.ts";

const { values } = parseArgs({ options: { split: { type: "string", default: "dev" } } });
const all = loadLongMemEval(DATA);
const dev = devQuestions(all);
const questions = (values.split === "held-out" ? headlineHeldOut(all, dev).questions : dev).filter((q) => q.evidence.turns.length);
// Should-be-empty tiers stay on dev: the held-out split has no tier sets of its own.
const probes = values.split === "dev" ? buildProbes(dev, loadTier1(), { timePrompts: loadTier1(TIER1_TIME) }).filter((p) => /^tier[123]/.test(p.tier)) : [];
const ALONE = [undefined, { k: 5, floor: 0.4 }, { k: 3, floor: 0.4 }, { k: 3, floor: 0.33 }, { k: 3, floor: 0.3 }];

console.log(`# Embedding recall alone, ${values.split}: ${questions.length} answerable questions${probes.length ? `, ${probes.length} should-be-empty prompts` : ""}\n`);
console.log("| Profile | alone | All evidence | Gained | Lost | Mean tokens | Tier 1 FI | Tier 1t FI | Tier 2 FI | Tier 3 FI |");
console.log("| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |");
for (const base of [PROFILES.claude, PROFILES.smallLocal] as Profile[]) {
  const embed = embedderFor(base);
  let before: boolean[] = [];
  for (const alone of ALONE) {
    const profile: Profile = { ...base, embedRecall: { ...base.embedRecall!, alone } };
    console.error(`${base.name} alone=${JSON.stringify(alone)}`);
    const complete = questions.map((q) => {
      const p = buildPacket({ history: q.sessions, message: q.question, profile, currentSessionId: q.current, embed });
      return { ok: packetRecall(q, p, profile.segmentTokens).complete, tokens: p.tokens };
    });
    if (!alone) before = complete.map((c) => c.ok);
    const gained = complete.filter((c, i) => c.ok && !before[i]).length;
    const lost = complete.filter((c, i) => !c.ok && before[i]).length;
    const tiers = probes.length ? scoreProfile(probes, profile) : [];
    const fi = (t: string) => tiers.find((r) => r.tier === t)?.falseInclusions.toFixed(2) ?? "–";
    const pct = `${((100 * complete.filter((c) => c.ok).length) / questions.length).toFixed(1)}%`;
    const tokens = Math.round(complete.reduce((a, c) => a + c.tokens, 0) / questions.length);
    const label = alone ? `k ${alone.k}, floor ${alone.floor}` : "off (shipped)";
    console.log(`| ${base.name} | ${label} | ${pct} | ${gained} | ${lost} | ${tokens} | ${fi("tier1-off-history")} | ${fi("tier1t-time-phrases")} | ${fi("tier2-cross-history")} | ${fi("tier3-evidence-ablated")} |`);
  }
}
