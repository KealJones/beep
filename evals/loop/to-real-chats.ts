// Turns the checked own-chat questions (chat-questions.json) into the real-chats set's questions.jsonl, so the recall
// check runs through `beep eval recall --set real-chats`, which replays each chat in day sessions the way the web chat
// keeps it. Each question is asked where its chat's context first filled (compactedAt), as chat-questions.ts does.
// Abstentions are left out: the real-chats recall check only scores questions with evidence.
//
//   node --experimental-strip-types evals/loop/to-real-chats.ts <chat-questions.json> <chats dir with picked/>
// Writes <chats dir>/questions.jsonl. Both stay private: never commit them.

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

interface Checked { chat: string; question: string; answer: string; evidence: number[]; abstention?: boolean }

export function toHand(questions: Checked[], cutOf: (chat: string) => number | undefined) {
  return questions
    .filter((q) => !q.abstention && q.evidence.length)
    .map((q) => {
      const at = cutOf(q.chat);
      return { chat: q.chat, ...(at === undefined ? {} : { at }), question: q.question, answer: q.answer, evidence: q.evidence };
    });
}

if (import.meta.url === pathToFileURL(process.argv[1]!).href) {
  const [file, dir] = process.argv.slice(2);
  if (!file || !dir) throw new Error("usage: to-real-chats.ts <chat-questions.json> <chats dir>");
  const cut = (chat: string) => (JSON.parse(readFileSync(join(dir, "picked", `${chat}.json`), "utf8")) as { compactedAt?: number }).compactedAt;
  const out = toHand(JSON.parse(readFileSync(file, "utf8")), cut);
  writeFileSync(join(dir, "questions.jsonl"), out.map((q) => JSON.stringify(q)).join("\n") + "\n");
  console.log(`${out.length} questions in ${join(dir, "questions.jsonl")}`);
}
