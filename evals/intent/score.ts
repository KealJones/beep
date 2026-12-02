// Scores the intent classifier on the locked test set (evals/intent/data/test.jsonl, written separately from the
// training set and never used to pick anything) against the grammar rules it could replace: extractRules for rules,
// the update cue for corrections, the interest-note patterns for preferences. Optional extra checks: PersonaChat
// persona lines (every one is about the speaker, so should read as fact, preference, event or ongoing), and any other labeled
// JSONL passed with --also.
//
//   node --experimental-strip-types --no-warnings evals/intent/score.ts [--also path.jsonl] [--persona path.json]

import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { extractRules, INTENTS, isUpdate, readIntent, type Intent } from "@beep/core";
import { notesFromTurn } from "../../packages/core/src/notes.ts";
import { loadEmbedder } from "../src/embedder.ts";
import { readJsonl, type Example } from "./train.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const { values } = parseArgs({ options: { also: { type: "string", multiple: true }, persona: { type: "string" } } });
const embed = loadEmbedder("potion-base-8M");

const GRAMMAR: Partial<Record<Intent, (text: string) => boolean>> = {
  rule: (t) => extractRules(t).length > 0,
  update: isUpdate,
  preference: (t) => notesFromTurn(t, { sessionId: "x", turn: 0 }).length > 0,
};

const prf = (gold: boolean[], pred: boolean[]) => {
  const tp = gold.filter((g, i) => g && pred[i]).length;
  const fp = pred.filter((p, i) => p && !gold[i]).length;
  const fn = gold.filter((g, i) => g && !pred[i]).length;
  const p = tp + fp ? tp / (tp + fp) : 0;
  const r = tp + fn ? tp / (tp + fn) : 0;
  return { p, r, f1: p + r ? (2 * p * r) / (p + r) : 0, tp, fp, fn };
};
const pct = (v: number) => `${(100 * v).toFixed(0)}%`;

function score(name: string, set: Example[]) {
  const reads = set.map((e) => readIntent(e.text, embed)!);
  const acc = reads.filter((r, i) => r.label === set[i]!.label).length / set.length;
  console.log(`\n## ${name}: ${set.length} sentences, classifier accuracy ${pct(acc)}\n`);
  console.log("| Label | Count | Classifier P / R / F1 | Grammar P / R / F1 | Either P / R / F1 |\n| --- | ---: | --- | --- | --- |");
  for (const l of INTENTS) {
    const gold = set.map((e) => e.label === l);
    const cls = reads.map((r) => r.label === l);
    const c = prf(gold, cls);
    const rule = GRAMMAR[l];
    const fmt = (x: ReturnType<typeof prf>) => `${pct(x.p)} / ${pct(x.r)} / ${pct(x.f1)}`;
    const g = rule ? prf(gold, set.map((e) => rule(e.text))) : undefined;
    const u = rule ? prf(gold, set.map((e, i) => rule(e.text) || cls[i]!)) : undefined;
    console.log(`| ${l} | ${gold.filter(Boolean).length} | ${fmt(c)} | ${g ? fmt(g) : "none today"} | ${u ? fmt(u) : ""} |`);
  }
  // Where the misses go.
  const confusion = new Map<string, number>();
  reads.forEach((r, i) => {
    if (r.label !== set[i]!.label) confusion.set(`${set[i]!.label} → ${r.label}`, (confusion.get(`${set[i]!.label} → ${r.label}`) ?? 0) + 1);
  });
  console.log(`\nMost common mix-ups: ${[...confusion].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([k, v]) => `${k} ${v}`).join(", ")}`);
}

score("Test set", readJsonl(join(HERE, "data/test.jsonl")));
for (const path of values.also ?? []) score(path, readJsonl(path));

if (values.persona && existsSync(values.persona)) {
  // PersonaChat persona lines: all about the speaker, written as profile facts.
  const lines = [...new Set((JSON.parse(readFileSync(values.persona, "utf8")) as { personality: string[] }[]).flatMap((d) => d.personality))];
  const reads = lines.map((t) => readIntent(t, embed)!);
  const personal = reads.filter((r) => ["fact", "preference", "event", "ongoing"].includes(r.label)).length;
  const by = Object.fromEntries(INTENTS.map((l) => [l, reads.filter((r) => r.label === l).length]));
  console.log(`\n## PersonaChat persona lines: ${lines.length}, read as fact, preference, event or ongoing: ${pct(personal / lines.length)}\n${JSON.stringify(by)}`);
}
