// One-time held-out check of the dev-tuned bars. Free: no model calls. Every bar in the packet builder was tuned on the
// dev slice, so this runs the same recall check on the held-out slice (evals/slices/longmemeval-s-heldout100.json,
// picked by a rule fixed before any run) at the shipped settings, and asks of each bar what it costs on dev and on
// held-out. Nothing here may be tuned on: a bar that looks overfit gets a note, not a new value.
//
//   node --experimental-strip-types evals/loop/held-out-check.ts [--out evals/results/longmemeval-s-heldout100-check.md]

import { writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { PROFILES, type Profile } from "@beep/core";
import { bm25Runs, devSlice, heldOutSlice, recallRuns, type RecallRun } from "../src/cli.ts";
import { embedderFor } from "../src/embedder.ts";
import { loadLongMemEval, type Question } from "../src/longmemeval.ts";
import { bootstrap } from "../src/run.ts";
import { DATA } from "./empty-rate.ts";

/** One bar, and the profile with only that bar taken away. */
export interface Bar {
  name: string;
  what: string;
  off: (p: Profile) => Profile;
  applies: (p: Profile) => boolean;
}

export const BARS: Bar[] = [
  { name: "minScore", what: "absolute bar: empty packet when no unit scores this share of the best possible", off: (p) => ({ ...p, minScore: 0 }), applies: (p) => p.minScore > 0 },
  // Kept just above 0 so the gate still computes each unit's probability and the pointer tier still sees it.
  { name: "unitGate", what: "unit gate: units under this evidence probability stay out", off: (p) => ({ ...p, unitGate: Number.MIN_VALUE }), applies: (p) => p.unitGate > 0 },
  { name: "embedFloor", what: "embedding veto: gate-kept units under this cosine to the message stay out", off: (p) => ({ ...p, embedFloor: 0 }), applies: (p) => (p.embedFloor ?? 0) > 0 },
  { name: "pointerGate", what: "pointer tier: medium units shrink to a one-line pointer, at most maxPointers", off: (p) => ({ ...p, pointerGate: 0 }), applies: (p) => p.pointerGate > 0 },
  { name: "pointerFloor", what: "pointer floor: medium units under this cosine drop instead of becoming pointers", off: (p) => ({ ...p, pointerFloor: undefined }), applies: (p) => p.pointerFloor !== undefined },
  { name: "tallyGate", what: "tally gate: counting-question pieces face the unit gate's bar", off: (p) => ({ ...p, tallyGate: 0 }), applies: (p) => p.tallyGate > 0 },
  { name: "minConfidence", what: "relative cutoff: units under this share of the best match stay out", off: (p) => ({ ...p, minConfidence: 0 }), applies: (p) => p.minConfidence > 0 },
];

/**
 * Fixed before the run. A bar "looks overfit" when what it costs on held-out (questions it loses minus questions it
 * gains, as a share of the split) is at least 2 points worse than on dev and at least 2 questions. One question is
 * 2.1 points on dev and 1.1 on held-out, so a smaller gap is one question's noise.
 */
export function verdict(dev: Effect, heldOut: Effect): string {
  const devNet = (dev.lost - dev.gained) / dev.n;
  const heldNet = (heldOut.lost - heldOut.gained) / heldOut.n;
  if (heldNet - devNet >= 0.02 && heldOut.lost - heldOut.gained >= 2) return "**looks overfit**";
  if (heldNet - devNet <= -0.02) return "holds (costs less on held-out)";
  return "holds";
}

export interface Effect {
  n: number;
  /** Questions whole with the bar off and not with it on. */
  lost: number;
  gained: number;
  /** Mean packet tokens the bar saves. */
  saved: number;
}

/** What a bar costs: the shipped runs against the same runs with the bar off, on the same questions. */
export function effect(on: RecallRun[], off: RecallRun[], score: (r: RecallRun) => boolean): Effect {
  const offById = new Map(off.map((r) => [r.q.id, r]));
  let lost = 0;
  let gained = 0;
  for (const r of on) {
    const o = offById.get(r.q.id)!;
    if (score(o) && !score(r)) lost++;
    if (!score(o) && score(r)) gained++;
  }
  return { n: on.length, lost, gained, saved: mean(off.map((r) => r.tokens)) - mean(on.map((r) => r.tokens)) };
}

function report(dev: Question[], heldOut: Question[]): string {
  const splits = { dev: dev.filter((q) => !q.abstention), "held-out": heldOut.filter((q) => !q.abstention) };
  const shipped: string[] = [];
  const paired: string[] = [];
  const bars: string[] = [];
  const flagged: string[] = [];
  for (const profile of Object.values(PROFILES) as Profile[]) {
    // Whole recall is the headline; with pointers on, readable (every pointer needed opens in the searches) is too.
    const scores: [string, (r: RecallRun) => boolean][] = [["whole", (r) => r.complete]];
    if (profile.pointerGate > 0) scores.push(["readable", (r) => r.readable ?? r.complete]);
    const runs = Object.fromEntries(Object.entries(splits).map(([k, qs]) => [k, recallRuns(qs, profile)])) as Record<keyof typeof splits, RecallRun[]>;
    for (const [split, rs] of Object.entries(runs)) {
      const base = bm25Runs(splits[split as keyof typeof splits], profile);
      // The same baseline held to each question's own packet size, so the two compare at matched tokens.
      const matched = rs.map((r) => bm25Runs([r.q], { ...profile, packetTokens: Math.max(1, Math.round(r.tokens)) })[0]!);
      const cells = scores.map(([, s]) => `${pct(share(rs, s))} (${interval(rs, s)})`);
      shipped.push(
        `| ${profile.name} | ${split} | ${rs.length} | ${cells[0]} | ${cells[1] ?? "-"} | ${fmt(mean(rs.map((r) => r.tokens)))} | ${pct(share(matched, (r) => r.complete))} | ${fmt(mean(matched.map((r) => r.tokens)))} | ${pct(share(base, (r) => r.complete))} | ${fmt(mean(base.map((r) => r.tokens)))} |`,
      );
      for (const [label, other] of [["at the packet's tokens", matched], ["filled to the ceiling", base]] as const) {
        const diffs = new Map(rs.map((r, i) => [r.q.id, (r.complete ? 1 : 0) - (other[i]!.complete ? 1 : 0)]));
        const [lo, hi] = bootstrap(diffs);
        paired.push(`| ${profile.name} | ${split} | ${label} | ${signed(share(rs, (r) => r.complete) - share(other, (r) => r.complete))} | ${signed(lo)} to ${signed(hi)} | ${[...diffs.values()].filter((d) => d > 0).length} | ${[...diffs.values()].filter((d) => d < 0).length} |`);
      }
    }
    for (const bar of BARS.filter((b) => b.applies(profile))) {
      const off = bar.off(profile);
      const offRuns = { dev: recallRuns(splits.dev, off), "held-out": recallRuns(splits["held-out"], off) };
      for (const [label, score] of scores) {
        const d = effect(runs.dev, offRuns.dev, score);
        const h = effect(runs["held-out"], offRuns["held-out"], score);
        const v = verdict(d, h);
        if (v.includes("overfit")) flagged.push(`${profile.name} ${bar.name} (${label})`);
        const cell = (e: Effect) => `${e.lost} / ${e.gained} (${signed(-(e.lost - e.gained) / e.n)})`;
        bars.push(`| ${profile.name} | ${bar.name} | ${label} | ${cell(d)} | ${cell(h)} | ${fmt(d.saved)} | ${fmt(h.saved)} | ${v} |`);
      }
    }
  }
  const embed = Object.values(PROFILES).every((p) => embedderFor(p));
  return [
    "# Held-out check of the dev-tuned bars: LongMemEval_S recall",
    "",
    `Run once, free, at the shipped settings on ${splits.dev.length} answerable dev questions and ${splits["held-out"].length} answerable held-out questions ([slices/longmemeval-s-heldout100.json](../slices/longmemeval-s-heldout100.json): 100 from the held-out pool, stratified by type, seed 20261130, fixed before this ran). ${embed ? "Embedding veto on (potion-base-8M)." : "**Embedder files missing, so the embedding veto was off: rerun after evals/scripts/fetch-embedders.sh.**"} No model calls. Nothing was retuned on these numbers. One question is ${pct(1 / splits.dev.length)} on dev and ${pct(1 / splits["held-out"].length)} on held-out; intervals are 95% bootstraps over questions.`,
    "",
    "## Shipped settings, dev against held-out",
    "",
    "| Profile | Split | Answerable | All evidence in packet, whole | Readable (pointers open in the searches) | Mean packet tokens | BM25 at the packet's tokens, whole | Its mean tokens | BM25 filled to the ceiling, whole | Its mean tokens |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    ...shipped,
    "",
    "Packet against plain BM25 top-k (same units, nothing else), whole recall: held to each question's own packet size, and filled to the profile's ceiling:",
    "",
    "| Profile | Split | BM25 | Difference | 95% interval | Only the packet | Only BM25 |",
    "| --- | --- | --- | --- | --- | --- | --- |",
    ...paired,
    "",
    "## What each bar costs",
    "",
    "Each row turns one bar off and keeps everything else shipped. Lost / gained counts the questions whose evidence is all in the packet with the bar off but not on, and the reverse; the share in brackets is the bar's net effect on recall. Tokens saved is the mean packet the bar trims. The rule, fixed before the run: a bar looks overfit when its net cost on held-out is at least 2 points worse than on dev and at least 2 questions. The unit gate's row keeps the gate's probability computed (bar at the smallest number above 0), so the pointer tier still runs.",
    "",
    "| Profile | Bar | Recall | Dev: lost / gained (net) | Held-out: lost / gained (net) | Dev: tokens saved | Held-out: tokens saved | Verdict |",
    "| --- | --- | --- | --- | --- | --- | --- | --- |",
    ...bars,
    "",
    "Bars:",
    "",
    ...BARS.map((b) => `- \`${b.name}\`: ${b.what}.`),
    "",
    `Flagged by the rule: ${flagged.length ? flagged.join(", ") : "none"}.`,
    "",
  ].join("\n");
}

const share = (runs: RecallRun[], s: (r: RecallRun) => boolean) => mean(runs.map((r) => (s(r) ? 1 : 0)));
const interval = (runs: RecallRun[], s: (r: RecallRun) => boolean) => bootstrap(new Map(runs.map((r) => [r.q.id, s(r) ? 1 : 0]))).map(pct).join(" to ");
const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
const signed = (x: number) => `${x >= 0 ? "+" : ""}${(x * 100).toFixed(1)}`;
const fmt = (x: number) => Math.round(x).toLocaleString("en-US");

if (import.meta.url === `file://${process.argv[1]}`) {
  const { values } = parseArgs({ options: { out: { type: "string", default: "evals/results/longmemeval-s-heldout100-check.md" } } });
  // Only the 150 questions are kept, so the other 350 histories can be freed.
  const [dev, heldOut] = ((all) => {
    const dev = devSlice(all);
    return [dev, heldOutSlice(all, dev)];
  })(loadLongMemEval(DATA));
  const text = report(dev, heldOut);
  writeFileSync(values.out!, text);
  console.log(text);
}
