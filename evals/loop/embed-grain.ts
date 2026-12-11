// Embedding grain for embedding recall: which unit of text should the cosine compare? For each answerable dev question,
// rank every user turn by four scores and check how many evidence user turns land in the top k:
//   whole     cosine(question, turn)                                   what embedRecall ships
//   sentence  max over the turn's sentences of cosine(question, s)     the variant embed-recall.ts found worse
//   q×clause  max over question clauses × turn clauses                 both sides split
//   q×turn    max over question clauses of cosine(c, turn)             only the question split
//   q×clause2 q×clause, keeping only clauses with two or more content words ("What is the number" drops)
// Prints the table, then for questions where whole finds evidence a split score misses, what took its places.
// A ranking check, not the packet: no floor, no BM25. Free, no model calls.
//
//   node --max-old-space-size=8192 --experimental-strip-types --no-warnings evals/loop/embed-grain.ts [--k 5] [--examples 6] [--split held-out]

import { parseArgs } from "node:util";
import { contentWords, cosine, PROFILES } from "@beep/core";
import { headlineHeldOut } from "../src/cli.ts";
import { embedderFor } from "../src/embedder.ts";
import { loadLongMemEval } from "../src/longmemeval.ts";
import { DATA, devQuestions } from "./empty-rate.ts";

const { values } = parseArgs({ options: { k: { type: "string", default: "5" }, examples: { type: "string", default: "6" }, split: { type: "string", default: "dev" } } });
const K = Number(values.k);
const embed = embedderFor(PROFILES.claude)!;
// Pieces under three words ("ok", "thanks!") read close to anything short, so they don't count as a piece.
const pieces = (text: string, split: RegExp) => {
  const out = text.split(split).map((s) => s.trim()).filter((s) => s.split(/\s+/).length >= 3);
  return out.length ? out : [text];
};
const sentences = (t: string) => pieces(t, /(?<=[.!?])\s+|\n+/);
const clauses = (t: string) => pieces(t, /[.!?;:,\n]+|\s+(?:and|but|also|so)\s+/i);
const contentClauses = (t: string) => {
  const kept = clauses(t).filter((c) => contentWords(c).length >= 2);
  return kept.length ? kept : [t];
};
const best = (qs: Float32Array[], xs: string[]) => {
  let top = -1, at = "";
  for (const x of xs) {
    const v = embed(x);
    for (const q of qs) {
      const c = cosine(q, v);
      if (c > top) (top = c), (at = x);
    }
  }
  return { score: top, piece: at };
};

type Mode = "whole" | "sentence" | "q×clause" | "q×turn" | "q×clause2";
const MODES: Mode[] = ["whole", "sentence", "q×clause", "q×turn", "q×clause2"];
const all = loadLongMemEval(DATA);
const devAll = devQuestions(all);
// q×clause2 was picked by reading dev misses, so held-out is the check.
const dev = (values.split === "held-out" ? headlineHeldOut(all, devAll).questions : devAll).filter((q) => q.evidence.turns.length);
const found = Object.fromEntries(MODES.map((m) => [m, 0])) as Record<Mode, number>;
let evidenceTotal = 0;
const examples: string[] = [];
for (const [n, q] of dev.entries()) {
  if (n % 10 === 0) console.error(`${n}/${dev.length}`);
  const whole = [embed(q.question)];
  const qClauses = clauses(q.question).map(embed);
  const qContent = contentClauses(q.question).map(embed);
  const turns = q.sessions.flatMap((s) => s.turns.flatMap((t, i) => (t.role === "user" ? [{ key: `${s.id}#${i}`, text: t.content }] : [])));
  const evidence = new Set(q.evidence.turns.filter((k) => turns.some((t) => t.key === k)));
  if (!evidence.size) continue;
  evidenceTotal += evidence.size;
  const score = (m: Mode) =>
    turns
      .map((t) => {
        const r =
          m === "whole" ? { score: cosine(whole[0]!, embed(t.text)), piece: t.text }
          : m === "sentence" ? best(whole, sentences(t.text))
          : m === "q×clause" ? best(qClauses, clauses(t.text))
          : m === "q×clause2" ? best(qContent, contentClauses(t.text))
          : best(qClauses, [t.text]);
        return { ...t, ...r };
      })
      .sort((a, b) => b.score - a.score)
      .slice(0, K);
  const tops = Object.fromEntries(MODES.map((m) => [m, score(m)])) as Record<Mode, ReturnType<typeof score>>;
  for (const m of MODES) found[m] += tops[m].filter((t) => evidence.has(t.key)).length;
  const lostBy = MODES.filter((m) => m !== "whole" && tops.whole.some((t) => evidence.has(t.key) && !tops[m].some((u) => u.key === t.key)));
  if (lostBy.length && examples.length < Number(values.examples)) {
    const ev = tops.whole.find((t) => evidence.has(t.key))!;
    const lines = [`### ${q.type}: "${q.question}"`, "", `Evidence turn whole found (cosine ${ev.score.toFixed(2)}): "${clip(ev.text, 220)}"`, ""];
    for (const m of lostBy) {
      lines.push(`${m} missed it; its top ${K} instead:`);
      for (const t of tops[m]) lines.push(`- ${t.score.toFixed(2)} ${evidence.has(t.key) ? "(evidence) " : ""}"${clip(t.piece, 140)}"`);
      lines.push("");
    }
    examples.push(lines.join("\n"));
  }
}
function clip(s: string, n: number) {
  const one = s.replace(/\s+/g, " ");
  return one.length > n ? one.slice(0, n - 1) + "…" : one;
}

console.log(`# Embedding grain, ${values.split}: ${dev.length} answerable questions, ${evidenceTotal} evidence user turns, top ${K}\n`);
console.log("| Grain | Evidence turns in top k |\n| --- | ---: |");
for (const m of MODES) console.log(`| ${m} | ${found[m]} (${((100 * found[m]) / evidenceTotal).toFixed(1)}%) |`);
console.log(`\n## Where whole found evidence a split score missed\n\n${examples.join("\n")}`);
