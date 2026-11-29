// Writes every unique exchange of a question set as JSONL {id, text}, the note writer's input.
//   node --experimental-strip-types evals/loop/export-exchanges.ts --out ex.jsonl [--data file] [--half A|B|all]

import { readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { exchangesOf } from "../src/gists.ts";
import { loadLongMemEval } from "../src/longmemeval.ts";
import { DATA, devQuestions } from "./empty-rate.ts";
import { halfOf } from "./packet-lab.ts";

const { values } = parseArgs({ options: { data: { type: "string" }, half: { type: "string", default: "all" }, out: { type: "string" } } });
let questions = values.data ? loadLongMemEval(values.data) : devQuestions(loadLongMemEval(DATA));
if (values.data && values.half !== "all") {
  const raw = JSON.parse(readFileSync(values.data, "utf8")) as { question_id: string; haystack_session_ids: string[] }[];
  const chatOf = new Map(raw.map((r) => [r.question_id, r.haystack_session_ids[0]!]));
  questions = questions.filter((q) => halfOf(chatOf.get(q.id) ?? q.id) === values.half);
}
const seen = new Map<string, string>();
for (const q of questions) for (const s of q.sessions) for (const ex of exchangesOf(s)) seen.set(ex.id, ex.text);
writeFileSync(values.out!, [...seen].map(([id, text]) => JSON.stringify({ id, text })).join("\n") + "\n");
console.log(`${seen.size} exchanges`);
