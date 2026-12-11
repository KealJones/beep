// Query expansion in chat search (profile.queryExpand): BM25 also scores the history's words Potion puts closest to
// each message word, weighted by cosine, so "siblings" can match "sister" (about.ts already does this for about-you
// lines). The real builder with it off and at a few floor and k settings: all-evidence recall on answerable questions
// and, on dev, false inclusions on the should-be-empty tiers (empty-rate.ts). Free, no model calls. Not in the app.
//
// With --links, definition-weighted rows instead: a neighbour the asked word's WordNet definition, synonyms or kinds
// name keeps its cosine ("siblings" -> sister), one it doesn't is discounted ("sister" -> brother).
//
//   python3 evals/scripts/wordnet-links.py   (once, for --links)
//   node --max-old-space-size=6144 --experimental-strip-types --no-warnings evals/loop/query-expand.ts [--split held-out] [--links]

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { buildPacket, PROFILES, type Profile } from "@beep/core";
import { headlineHeldOut } from "../src/cli.ts";
import { embedderFor } from "../src/embedder.ts";
import { loadLongMemEval } from "../src/longmemeval.ts";
import { packetRecall } from "../src/recall.ts";
import { buildProbes, DATA, devQuestions, loadTier1, scoreProfile, TIER1_TIME } from "./empty-rate.ts";

const { values } = parseArgs({ options: { split: { type: "string", default: "dev" }, links: { type: "boolean", default: false } } });
const all = loadLongMemEval(DATA);
const dev = devQuestions(all);
const questions = (values.split === "held-out" ? headlineHeldOut(all, dev).questions : dev).filter((q) => q.evidence.turns.length);
const probes = values.split === "dev" ? buildProbes(dev, loadTier1(), { timePrompts: loadTier1(TIER1_TIME) }).filter((p) => /^tier[123]/.test(p.tier)) : [];
// 0.6 / 5 is about.ts's setting; one step looser and one tighter around it.
const links = values.links ? (JSON.parse(readFileSync(join(import.meta.dirname, "../data/wordnet-links.json"), "utf8")) as Record<string, string[]>) : undefined;
const SETTINGS: Profile["queryExpand"][] = links
  ? [undefined, { floor: 0.6, k: 5, links, discount: 0.5 }, { floor: 0.5, k: 10, links, discount: 0.5 }, { floor: 0.5, k: 10, links, discount: 0.25 }]
  : [undefined, { floor: 0.6, k: 5 }, { floor: 0.5, k: 5 }, { floor: 0.7, k: 3 }];

console.log(`# Query expansion, ${values.split}: ${questions.length} answerable questions${probes.length ? `, ${probes.length} should-be-empty prompts` : ""}\n`);
console.log("| Profile | queryExpand | All evidence | Gained | Lost | Mean tokens | Tier 1 FI | Tier 1t FI | Tier 2 FI | Tier 3 FI |");
console.log("| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |");
for (const base of [PROFILES.claude, PROFILES.smallLocal] as Profile[]) {
  const embed = embedderFor(base);
  let before: boolean[] = [];
  for (const queryExpand of SETTINGS) {
    const profile: Profile = { ...base, queryExpand };
    console.error(`${base.name} ${queryExpand ? `${queryExpand.floor}/${queryExpand.k}${queryExpand.links ? ` ×${queryExpand.discount}` : ""}` : "off"}`);
    const rows = questions.map((q) => {
      const p = buildPacket({ history: q.sessions, message: q.question, profile, currentSessionId: q.current, embed });
      return { ok: packetRecall(q, p, profile.segmentTokens).complete, tokens: p.tokens };
    });
    if (!queryExpand) before = rows.map((r) => r.ok);
    const tiers = probes.length ? scoreProfile(probes, profile) : [];
    const fi = (t: string) => tiers.find((r) => r.tier === t)?.falseInclusions.toFixed(2) ?? "–";
    const ok = rows.filter((r) => r.ok).length;
    const label = queryExpand ? `floor ${queryExpand.floor}, k ${queryExpand.k}${queryExpand.links ? `, links, others ×${queryExpand.discount}` : ""}` : "off (shipped)";
    console.log(`| ${base.name} | ${label} | ${((100 * ok) / rows.length).toFixed(1)}% | ${rows.filter((r, i) => r.ok && !before[i]).length} | ${rows.filter((r, i) => !r.ok && before[i]).length} | ${Math.round(rows.reduce((a, r) => a + r.tokens, 0) / rows.length)} | ${fi("tier1-off-history")} | ${fi("tier1t-time-phrases")} | ${fi("tier2-cross-history")} | ${fi("tier3-evidence-ablated")} |`);
  }
}
