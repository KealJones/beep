// Pain miner (evals/README.md, "Pain-mined"): finds the moments in real chat exports where memory failed or a
// follow-up leaned on what was just said, and writes them out for labeling. Free, no model calls.
//
//   node --experimental-strip-types evals/loop/pain-mine.ts evals/data/exports/*.json [--out evals/data/pain/candidates.jsonl]
//
// Takes Claude.ai and ChatGPT exports (see ../src/exports.ts for which files and where to get them).
// The output goes under evals/data/, which git ignores, since it's real chats.
//
// Kinds:
//   failure   "you forgot", "I already told you", "that's wrong": the turn before it is a miss, and what was missed is the label
//   ack       a bare "go" / "yes": the label is which offer it took up
//   bundle    "do all that": the label is the set of open offers
//   result    "multiply it by 32": the label is the number "it" meant
//   ordinal   "the second one": the label is the list item
//   update    "actually it's the 24th": the label is the fact it replaces
//   rule      "from now on always…": the label is the rule and its scope

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { parseArgs } from "node:util";
import { extractRules } from "@beep/core";
import { isAck } from "../../packages/core/src/registers.ts";
import { readExports, type ExportChat } from "../src/exports.ts";

export interface Candidate {
  kind: string;
  source: ExportChat["source"];
  chat: string;
  title: string;
  index: number;
  date?: string;
  message: string;
  /** The assistant turn before it, clipped: most labels are read off this. */
  before: string;
}

const FAILURE =
  /\b(?:you forgot|you missed|you didn'?t (?:remember|include)|i (?:already )?(?:told|said|mentioned) (?:you|that|this)|as i said|like i said|we already (?:decided|talked|did)|that'?s (?:wrong|not right|not what)|not what i asked|look at our (?:past|previous|old) chats|re-?read|scroll up|te dije|ya te dije|te olvidaste)\b/i;
const RESULT = /\b(?:multipl\w*|times|divide\w*|double|triple|halve|plus|minus|percent|%)\b.*\b(?:it|that|this)\b|\b(?:it|that|this)\b.*\b(?:multipl\w*|times|divide\w*|plus|minus)\b/i;
const ORDINAL = /\b(?:first|second|third|fourth|fifth|last|other) (?:one|option|item|choice|idea)\b/i;
const UPDATE = /^\s*(?:actually|correction|scratch that|update:|en realidad)\b/i;
// Only for finding moments to label in old chats; the app reads no such cue (offers are the model's, loops.ts).
const BUNDLE = /\b(?:do|go|run|handle|make|send|haz|hazlo|hagan)\b.*\b(?:all (?:of )?(?:that|those|them|it|this|these)|everything|both|todo(?: eso)?)\b/i;

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

export function kindsOf(message: string): string[] {
  const kinds: string[] = [];
  if (FAILURE.test(message)) kinds.push("failure");
  if (BUNDLE.test(message)) kinds.push("bundle");
  else if (isAck(message)) kinds.push("ack");
  if (RESULT.test(message)) kinds.push("result");
  if (ORDINAL.test(message)) kinds.push("ordinal");
  if (UPDATE.test(message)) kinds.push("update");
  if (extractRules(message).length) kinds.push("rule");
  return kinds;
}

export function mine(chats: ExportChat[]): Candidate[] {
  const out: Candidate[] = [];
  for (const chat of chats) {
    chat.turns.forEach((t, index) => {
      if (t.role !== "user") return;
      const before = chat.turns[index - 1]?.role === "assistant" ? chat.turns[index - 1]!.content : "";
      for (const kind of kindsOf(t.content)) {
        out.push({ kind, source: chat.source, chat: chat.id, title: chat.title, index, date: t.time, message: clip(t.content, 600), before: clip(before, 1200) });
      }
    });
  }
  return out;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { out: { type: "string", default: "evals/data/pain/candidates.jsonl" } } });
  if (!positionals.length) {
    console.error("usage: pain-mine.ts export.json... [--out file]");
    process.exit(1);
  }
  const found = mine(readExports(positionals).chats);
  mkdirSync(dirname(values.out!), { recursive: true });
  writeFileSync(values.out!, found.map((c) => JSON.stringify(c)).join("\n") + "\n");
  const tally = new Map<string, number>();
  for (const c of found) tally.set(`${c.source} ${c.kind}`, (tally.get(`${c.source} ${c.kind}`) ?? 0) + 1);
  console.log(`${found.length} candidates → ${values.out}`);
  for (const [k, n] of [...tally].sort()) console.log(`  ${k}: ${n}`);
}
