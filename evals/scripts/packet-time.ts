// Times how long Beep takes to build each question's packet on BEAM, with no model calls: the step the reader
// latency in eval summaries leaves out. It runs the eval's own packet step (firstMessages "packet"), so it times
// exactly what the runs built, except the look-back notes, which need model calls and are left out.
//
//   node --experimental-strip-types evals/scripts/packet-time.ts [split] [conversations]
//   node --experimental-strip-types evals/scripts/packet-time.ts 500K 7,3,14,1,15
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { cpus } from "node:os";
import { PROFILES } from "@beep/core";
import { firstMessages } from "../src/arms.ts";
import { beamQuestions, loadBeamFile, pickConversations } from "../src/beam.ts";
import { embedderFor } from "../src/embedder.ts";

const split = process.argv[2] ?? "500K";
const ids = (process.argv[3] ?? "7,3,14,1,15").split(",");
const file = join(dirname(fileURLToPath(import.meta.url)), "../data/beam", `${split}.jsonl`);
const profile = PROFILES.claude;

let t = performance.now();
if (!embedderFor(profile)) throw new Error("No embedder: run evals/scripts/fetch-embedders.sh first, or the times leave out the embedding step.");
console.log(`Embedder loaded in ${(performance.now() - t).toFixed(0)} ms (once per process, not per question).`);
console.log(`Machine: ${cpus()[0]?.model ?? "unknown"}, Node ${process.version}`);

const stats = (ms: number[]) => {
  const s = [...ms].sort((a, b) => a - b);
  const at = (p: number) => s[Math.min(s.length - 1, Math.floor(p * s.length))]!;
  return `median ${at(0.5).toFixed(0)} ms, mean ${(s.reduce((a, b) => a + b, 0) / s.length).toFixed(0)} ms, p90 ${at(0.9).toFixed(0)} ms, max ${s.at(-1)!.toFixed(0)} ms`;
};

const all: number[] = [];
for (const c of pickConversations(loadBeamFile(file), { conversations: ids })) {
  const ms: number[] = [];
  for (const q of beamQuestions(c)) {
    t = performance.now();
    firstMessages("packet", q, profile);
    ms.push(performance.now() - t);
  }
  all.push(...ms);
  console.log(`Conversation ${c.conversation_id}: ${ms.length} questions, ${stats(ms)}`);
}
console.log(`All ${all.length}: ${stats(all)}`);
