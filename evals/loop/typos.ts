// Spelling guesses (profile.spellGuess): LongMemEval's questions are spelled right, so this makes typo'd copies,
// deterministically: about half the content words of four letters or more get one typing slip, a swap of two
// neighbouring letters, a dropped letter, or a stretched letter ("waht", "sistr", "yesss"). The real builder with
// guesses off and on: all-evidence recall on clean and typo'd questions and, on dev, false inclusions on the
// should-be-empty tiers (clean prompts, so a guess there can only add junk). Free, no model calls.
//
//   node --max-old-space-size=4096 --experimental-strip-types --no-warnings evals/loop/typos.ts [--split held-out]

import { createHash } from "node:crypto";
import { parseArgs } from "node:util";
import { buildPacket, contentWords, PROFILES, type Profile } from "@beep/core";
import { headlineHeldOut } from "../src/cli.ts";
import { embedderFor } from "../src/embedder.ts";
import { loadLongMemEval } from "../src/longmemeval.ts";
import { packetRecall } from "../src/recall.ts";
import { buildProbes, DATA, devQuestions, loadTier1, scoreProfile, TIER1_TIME } from "./empty-rate.ts";

const { values } = parseArgs({ options: { split: { type: "string", default: "dev" } } });

/** A number in [0, 1) from a string, so the same question always gets the same typos. */
const unit = (s: string) => createHash("sha1").update(s).digest().readUInt32BE(0) / 2 ** 32;

/** One typing slip in about half the content words of four letters or more. */
export function typo(question: string): string {
  return question.replace(/[A-Za-z]{4,}/g, (w) => {
    if (!contentWords(w).length || unit(`pick ${w}`) >= 0.5) return w;
    const i = 1 + Math.floor(unit(`at ${w}`) * (w.length - 2));
    const kind = Math.floor(unit(`kind ${w}`) * 3);
    if (kind === 0) return w.slice(0, i) + w[i + 1] + w[i] + w.slice(i + 2);
    if (kind === 1) return w.slice(0, i) + w.slice(i + 1);
    return w.slice(0, i) + w[i]!.repeat(4) + w.slice(i + 1);
  });
}

const all = loadLongMemEval(DATA);
const dev = devQuestions(all);
const questions = (values.split === "held-out" ? headlineHeldOut(all, dev).questions : dev).filter((q) => q.evidence.turns.length);
const probes = values.split === "dev" ? buildProbes(dev, loadTier1(), { timePrompts: loadTier1(TIER1_TIME) }).filter((p) => /^tier[123]/.test(p.tier)) : [];

console.log(`# Spelling guesses, ${values.split}: ${questions.length} answerable questions${probes.length ? `, ${probes.length} should-be-empty prompts` : ""}\n`);
for (const q of questions.slice(0, 3)) console.log(`- "${q.question}" -> "${typo(q.question)}"`);
console.log("\n| Profile | Guesses | Clean recall | Typo'd recall | Typo'd gained | Typo'd lost | Guesses per typo'd question | Tier 1 FI | Tier 1t FI | Tier 2 FI | Tier 3 FI |");
console.log("| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |");
for (const base of [PROFILES.claude, PROFILES.smallLocal] as Profile[]) {
  const embed = embedderFor(base);
  let before: boolean[] = [];
  for (const [spellGuess, spellWeight] of [[false, 1], [true, 1], [true, 0.5]] as const) {
    const profile: Profile = { ...base, spellGuess, spellWeight };
    const recall = (m: (q: string) => string) => questions.map((q) => packetRecall(q, buildPacket({ history: q.sessions, message: m(q.question), profile, currentSessionId: q.current, embed }), profile.segmentTokens).complete);
    const clean = recall((x) => x);
    const typod = recall(typo);
    if (!spellGuess) before = typod;
    const tiers = probes.length ? scoreProfile(probes, profile) : [];
    const fi = (t: string) => tiers.find((r) => r.tier === t)?.falseInclusions.toFixed(2) ?? "–";
    const pct = (xs: boolean[]) => `${((100 * xs.filter(Boolean).length) / xs.length).toFixed(1)}%`;
    const perQ = spellGuess ? (questions.reduce((a, q) => a + (buildPacket({ history: q.sessions, message: typo(q.question), profile, currentSessionId: q.current, embed }).text.match(/" as "/g)?.length ?? 0), 0) / questions.length).toFixed(2) : "–";
    console.log(`| ${base.name} | ${spellGuess ? `on, weight ${spellWeight}` : "off (shipped)"} | ${pct(clean)} | ${pct(typod)} | ${typod.filter((x, i) => x && !before[i]).length} | ${typod.filter((x, i) => !x && before[i]).length} | ${perQ} | ${fi("tier1-off-history")} | ${fi("tier1t-time-phrases")} | ${fi("tier2-cross-history")} | ${fi("tier3-evidence-ablated")} |`);
  }
}
