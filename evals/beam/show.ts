// One BEAM question laid out for a person, free (no model calls): the question, BEAM's answer and rubric, the evidence
// turns with their place in the chat, and the packet arm's first message exactly as the reader gets it.
// node --experimental-strip-types evals/beam/show.ts --split 500K --question beam-500K-3-event_ordering-1
// Needs evals/data/beam/<split>.jsonl (evals/scripts/prep-beam.py) and the meaning model.

import { parseArgs } from "node:util";
import { profileByName } from "@beep/core";
import { firstMessages } from "../src/arms.ts";
import { beamQuestions, loadBeamFile } from "../src/beam.ts";

const { values } = parseArgs({ options: { split: { type: "string", default: "500K" }, question: { type: "string" }, arm: { type: "string", default: "packet" } } });
const profile = profileByName("claude")!;
const q = loadBeamFile(`evals/data/beam/${values.split}.jsonl`)
  .flatMap(beamQuestions)
  .find((x) => x.id === values.question);
if (!q) throw new Error(`No question ${values.question} in BEAM-${values.split}`);

console.log(`# ${q.id}\n\n${q.question}\n\n## Expected answer\n\n${q.answer}\n`);
if (q.rubric?.length) console.log(`## Rubric\n\n${q.rubric.map((r) => `- ${r}`).join("\n")}\n`);
console.log(`## Evidence turns (${q.sessions.length} chats in the history)\n`);
for (const k of q.evidence.turns) {
  const [sid, i] = k.split("#");
  const s = q.sessions.findIndex((x) => x.id === sid);
  const t = q.sessions[s]?.turns[Number(i)];
  console.log(`- ${k} (chat ${s + 1}, ${q.sessions[s]?.date ?? "no date"}) ${t?.role}: ${(t?.content ?? "(missing)").replace(/\s+/g, " ").slice(0, 400)}`);
}
const { messages } = firstMessages(values.arm as "packet", q, profile);
console.log(`\n## First messages, ${values.arm} arm\n`);
for (const m of messages) {
  const text = typeof m.content === "string" ? m.content : JSON.stringify(m.content, null, 1);
  console.log(`### ${m.role}\n\n${text}\n`);
}
