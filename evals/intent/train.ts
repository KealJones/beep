// Trains the intent classifier (packages/core/src/intent.ts) on evals/intent/data/train.jsonl and writes its weights
// to packages/core/src/intent-weights.ts. Picks the L2 strength by 5-fold cross-validation on the training set alone;
// the test set (score.ts) is never read here.
//
//   node --experimental-strip-types --no-warnings evals/intent/train.ts

import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { INTENTS, intentFeatures, readWith, type Intent, type IntentModel } from "@beep/core";
import { loadEmbedder } from "../src/embedder.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const EMBED_MODEL = "potion-base-8M";
const OUT = join(HERE, "../../packages/core/src/intent-weights.ts");

export interface Example {
  text: string;
  label: Intent;
}

export const readJsonl = (path: string): Example[] =>
  readFileSync(path, "utf8")
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as Example)
    .filter((e) => (INTENTS as readonly string[]).includes(e.label));

/** Softmax regression by full-batch Adam, classes weighted by 1/sqrt(frequency) so the small ones still count. */
export function fit(X: number[][], y: number[], l2: number, epochs = 400, lr = 0.05): IntentModel {
  const k = INTENTS.length;
  const d = X[0]!.length;
  const w = Array.from({ length: k }, () => new Array<number>(d).fill(0));
  const b = new Array<number>(k).fill(0);
  const count = new Array<number>(k).fill(0);
  for (const c of y) count[c]!++;
  const cw = count.map((c) => (c ? 1 / Math.sqrt(c) : 0));
  const norm = y.reduce((a, c) => a + cw[c]!, 0);
  const m = { w: w.map((r) => r.map(() => 0)), b: b.map(() => 0) };
  const v = { w: w.map((r) => r.map(() => 0)), b: b.map(() => 0) };
  const [b1, b2, eps] = [0.9, 0.999, 1e-8];
  for (let t = 1; t <= epochs; t++) {
    const gw = w.map((r) => r.map(() => 0));
    const gb = new Array<number>(k).fill(0);
    X.forEach((x, n) => {
      const z = w.map((row, i) => row.reduce((a, wj, j) => a + wj * x[j]!, b[i]!));
      const mx = Math.max(...z);
      const e = z.map((s) => Math.exp(s - mx));
      const s = e.reduce((a, q) => a + q, 0);
      const weight = cw[y[n]!]! / norm;
      for (let i = 0; i < k; i++) {
        const g = (e[i]! / s - (i === y[n] ? 1 : 0)) * weight;
        gb[i]! += g;
        const row = gw[i]!;
        for (let j = 0; j < d; j++) row[j]! += g * x[j]!;
      }
    });
    for (let i = 0; i < k; i++) {
      for (let j = 0; j < d; j++) {
        const g = gw[i]![j]! + l2 * w[i]![j]!;
        m.w[i]![j] = b1 * m.w[i]![j]! + (1 - b1) * g;
        v.w[i]![j] = b2 * v.w[i]![j]! + (1 - b2) * g * g;
        w[i]![j]! -= (lr * (m.w[i]![j]! / (1 - b1 ** t))) / (Math.sqrt(v.w[i]![j]! / (1 - b2 ** t)) + eps);
      }
      m.b[i] = b1 * m.b[i]! + (1 - b1) * gb[i]!;
      v.b[i] = b2 * v.b[i]! + (1 - b2) * gb[i]! * gb[i]!;
      b[i]! -= (lr * (m.b[i]! / (1 - b1 ** t))) / (Math.sqrt(v.b[i]! / (1 - b2 ** t)) + eps);
    }
  }
  return { embedModel: EMBED_MODEL, labels: INTENTS, w, b };
}

/** Macro F1 over the labels. */
export function macroF1(gold: Intent[], pred: Intent[]): number {
  return (
    INTENTS.reduce((sum, l) => {
      const tp = gold.filter((g, i) => g === l && pred[i] === l).length;
      const fp = pred.filter((p, i) => p === l && gold[i] !== l).length;
      const fn = gold.filter((g, i) => g === l && pred[i] !== l).length;
      return sum + (tp ? (2 * tp) / (2 * tp + fp + fn) : 0);
    }, 0) / INTENTS.length
  );
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const embed = loadEmbedder(EMBED_MODEL);
  const train = readJsonl(join(HERE, "data/train.jsonl"));
  const X = train.map((e) => intentFeatures(e.text, embed));
  const y = train.map((e) => INTENTS.indexOf(e.label));
  // Folds by position after a fixed shuffle, so reruns pick the same L2.
  const order = train.map((_, i) => i).sort((a, b) => ((a * 2654435761) % 1009) - ((b * 2654435761) % 1009));
  const folds = 5;
  let best = { l2: 0, f1: -1 };
  for (const l2 of [1e-4, 1e-3, 3e-3, 1e-2, 3e-2]) {
    const gold: Intent[] = [];
    const pred: Intent[] = [];
    for (let f = 0; f < folds; f++) {
      const test = new Set(order.filter((_, i) => i % folds === f));
      const tr = order.filter((i) => !test.has(i));
      const model = fit(tr.map((i) => X[i]!), tr.map((i) => y[i]!), l2, 250);
      for (const i of test) {
        gold.push(train[i]!.label);
        pred.push(readWith(model, X[i]!).label);
      }
    }
    const f1 = macroF1(gold, pred);
    console.log(`L2 ${l2}: cross-validated macro F1 ${f1.toFixed(3)}`);
    if (f1 > best.f1) best = { l2, f1 };
  }
  const model = fit(X, y, best.l2);
  const round = (v: number) => Math.round(v * 1e4) / 1e4;
  writeFileSync(
    OUT,
    `// Written by evals/intent/train.ts from ${train.length} labeled sentences (L2 ${best.l2}, cross-validated macro F1 ${best.f1.toFixed(3)}). Don't edit by hand.\n` +
      `import type { IntentModel } from "./intent.ts";\n` +
      `export const INTENT_WEIGHTS: IntentModel = ${JSON.stringify({ embedModel: model.embedModel, labels: model.labels, w: model.w.map((r) => r.map(round)), b: model.b.map(round) })};\n`,
  );
  console.log(`Wrote ${OUT} (L2 ${best.l2}).`);
}
