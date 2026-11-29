// Turns questions written against your own picked chats into a LongMemEval_S-shaped file, so the same loader, packet
// builder, recall check, arms and judge run on them as on the public set. Free, no model calls.
//
//   node --experimental-strip-types evals/loop/chat-questions.ts evals/data/chat-questions.json [--picked evals/data/picked] [--out evals/data/chat-questions-lme.json]
//   npm run cli -- eval recall --data evals/data/chat-questions-lme.json --split all
//
// Each question is asked right where its chat's context window first filled (`compactedAt` from pick-chats.ts), and its
// haystack is that chat's turns before then: what compaction would have squeezed. Every quote has to sit word for word
// in its evidence turn before the cut, and an abstention's terms nowhere before it, or the build stops: a question that
// can't be grounded in the chat isn't a test. The questions and chats are private, so they live under evals/data/.

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import type { Picked } from "./pick-chats.ts";

export interface ChatQuestion {
  id: string;
  /** Picked chat file stem, `${source}-${id}`. */
  chat: string;
  /** What it tests for Beep: aside, count, preference, user-fact, assistant-fact, decision, temporal, abstention. */
  kind: string;
  /** LongMemEval question type, which picks the judge prompt. */
  type: string;
  abstention?: boolean;
  question: string;
  answer: string;
  /** Turn indexes in the chat, all before the cut. */
  evidence: number[];
  quotes: { turn: number; text: string }[];
  /** For abstention: words that appear nowhere before the cut. */
  absent_terms?: string[];
}

const norm = (s: string) => s.replace(/\s+/g, " ").trim().toLowerCase();
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
// shortcut: fixed UTC-7 (Phoenix has no DST), the chats' owner's zone; take a zone argument if others' chats come in.
export function lmeDate(iso: string): string {
  const d = new Date(Date.parse(iso) - 7 * 3600_000);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}/${p(d.getUTCMonth() + 1)}/${p(d.getUTCDate())} (${DAYS[d.getUTCDay()]}) ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
}

/** Why a question can't be grounded in its chat, or nothing when it can. */
export function groundingErrors(q: ChatQuestion, chat: Picked): string[] {
  const cut = chat.compactedAt ?? chat.turns.length;
  const pre = chat.turns.slice(0, cut).map((t) => norm(t.content));
  const errs: string[] = [];
  if (q.abstention) {
    if (q.evidence.length) errs.push("abstention with evidence");
    if (!q.absent_terms?.length) errs.push("abstention without absent_terms");
    for (const term of q.absent_terms ?? []) if (pre.some((p) => p.includes(norm(term)))) errs.push(`"${term}" is said before the cut`);
    return errs;
  }
  if (!q.evidence.length) errs.push("no evidence");
  for (const i of q.evidence) {
    if (!(i >= 0 && i < cut)) errs.push(`turn ${i} is not before the cut (${cut})`);
    else if (!q.quotes.some((x) => x.turn === i)) errs.push(`turn ${i} has no quote`);
  }
  for (const x of q.quotes) if (!q.evidence.includes(x.turn) || !pre[x.turn]?.includes(norm(x.text))) errs.push(`quote not in turn ${x.turn}`);
  return errs;
}

/** One LongMemEval_S entry per question; loadLongMemEval reads it as is. */
export function toLongMemEval(questions: ChatQuestion[], chats: Map<string, Picked>) {
  return questions.map((q) => {
    const chat = chats.get(q.chat);
    if (!chat) throw new Error(`${q.id}: no picked chat ${q.chat}`);
    const errs = groundingErrors(q, chat);
    if (errs.length) throw new Error(`${q.id}: ${errs.join("; ")}`);
    const cut = chat.compactedAt ?? chat.turns.length;
    const asked = chat.turns[cut]?.time ?? chat.turns[cut - 1]?.time ?? chat.created;
    return {
      question_id: q.abstention ? `${q.id}_abs` : q.id,
      question_type: q.type,
      question: q.question,
      question_date: lmeDate(asked),
      answer: q.answer,
      answer_session_ids: q.abstention ? [] : [q.chat],
      haystack_dates: [lmeDate(chat.created)],
      haystack_session_ids: [q.chat],
      haystack_sessions: [chat.turns.slice(0, cut).map((t, i) => ({ role: t.role, content: t.content, ...(t.time ? { time: lmeDate(t.time) } : {}), ...(q.evidence.includes(i) ? { has_answer: true } : {}) }))],
      beep_kind: q.kind,
      // The words that answer it, for a quote check that doesn't need a whole long reply in the packet.
      beep_quotes: q.quotes.map((x) => x.text),
    };
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { picked: { type: "string", default: "evals/data/picked" }, out: { type: "string", default: "evals/data/chat-questions-lme.json" } } });
  if (positionals.length !== 1) {
    console.error("usage: chat-questions.ts questions.json [--picked dir] [--out file]");
    process.exit(1);
  }
  const questions: ChatQuestion[] = JSON.parse(readFileSync(positionals[0]!, "utf8"));
  const chats = new Map([...new Set(questions.map((q) => q.chat))].map((stem) => [stem, JSON.parse(readFileSync(join(values.picked!, `${stem}.json`), "utf8")) as Picked]));
  const out = toLongMemEval(questions, chats);
  writeFileSync(values.out!, JSON.stringify(out));
  console.log(`${out.length} questions from ${chats.size} chats → ${values.out}`);
}
