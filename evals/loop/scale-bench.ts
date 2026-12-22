// How long one packet takes as the history grows. Stacks k LongMemEval histories into one (sessions renamed so they
// don't collide, sorted by date) and times buildPacket on the claude profile with the real embedder: "first" is the first
// message (every user turn gets embedded), "later" the slowest of three messages after it (embeddings cached).
// Write-up: docs/research/history-scale.md.
//
//   node --max-old-space-size=6000 --experimental-strip-types --no-warnings evals/loop/scale-bench.ts [--data file] [--stack 1,2,4,8]
//
// The write-up's numbers stack LongMemEval_M histories (~1.4M tokens each, a cut made with
// evals/scripts/split-longmemeval-m.py, in PR #97); the default _S file stacks ~115K-token histories, so use bigger --stack values.

import { parseArgs } from "node:util";
import { buildPacket, estimateTokens, PROFILES, type Session } from "@beep/core";
import { embedderFor } from "../src/embedder.ts";
import { loadLongMemEval } from "../src/longmemeval.ts";
import { DATA } from "./empty-rate.ts";

const { values } = parseArgs({ options: { data: { type: "string", default: DATA }, stack: { type: "string", default: "1,2,4,8" } } });
const qs = loadLongMemEval(values.data!);
const profile = PROFILES.claude;
const seconds = (f: () => unknown) => {
  const t = performance.now();
  f();
  return (performance.now() - t) / 1000;
};

console.log("| Histories stacked | Sessions | Turns | Tokens | First message | Later messages | Memory (RSS) |\n| ---: | ---: | ---: | ---: | ---: | ---: | ---: |");
for (const k of values.stack!.split(",").map(Number)) {
  if (k > qs.length) throw new Error(`--stack ${k}: the file has only ${qs.length} questions`);
  const history: Session[] = qs.slice(0, k).flatMap((q, i) => q.sessions.map((s) => ({ ...s, id: `${i}:${s.id}` })));
  history.sort((a, b) => (a.date ?? "").localeCompare(b.date ?? ""));
  const tokens = history.reduce((a, s) => a + s.turns.reduce((b, t) => b + estimateTokens(t.content), 0), 0);
  const turns = history.reduce((a, s) => a + s.turns.length, 0);
  const embed = embedderFor(profile)!; // a fresh cache per size, so "first" pays every embedding again
  const now = new Date("2024-01-01T00:00:00Z");
  const first = seconds(() => buildPacket({ history, message: qs[0]!.question, profile, embed, now }));
  const later = Math.max(...[qs[1]!.question, qs[2]!.question, "how many siblings do I have in total?"].map((message) => seconds(() => buildPacket({ history, message, profile, embed, now }))));
  const fmt = (n: number) => n.toLocaleString("en-US");
  console.log(`| ${k} | ${fmt(history.length)} | ${fmt(turns)} | ${(tokens / 1e6).toFixed(1)}M | ${first.toFixed(1)}s | ${later.toFixed(2)}s | ${Math.round(process.memoryUsage().rss / 1e6)} MB |`);
}
