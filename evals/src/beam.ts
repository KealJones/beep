// BEAM, "Beyond a Million Tokens" (Tavakoli et al., arXiv 2510.27246, CC BY-SA 4.0): long chats between a user and an
// assistant, 20 probing questions per conversation (2 per ability), scored by a rubric. evals/scripts/prep-beam.py writes
// evals/data/beam/<split>.jsonl; this reads it into the harness's Question shape. Every question of a conversation shares
// its history (historyKey), so compaction summarizes a conversation once, as BEAM ingests once and asks 20.

import { readFileSync } from "node:fs";
import type { Session } from "@beep/core";
import type { Question } from "./longmemeval.ts";

export const BEAM_SPLITS = ["100K", "500K", "1M"] as const;
/** The seed that orders each split's conversations, fixed before any run (PREREGISTRATION.md). */
export const BEAM_SEED = 20261202;

export interface BeamTurn {
  role: "user" | "assistant";
  content: string;
  /** BEAM's "->-> n,m" marker, taken off the text the model sees. */
  marker: string | null;
  id: number;
}
export interface BeamConversation {
  conversation_id: string;
  split: string;
  sessions: { anchor: string; turns: BeamTurn[] }[];
  questions: (Record<string, unknown> & { category: string; question: string; rubric: string[] })[];
}

export const loadBeamFile = (path: string): BeamConversation[] =>
  readFileSync(path, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as BeamConversation);

const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/** "March-15-2024" → "2024/03/15 (Fri) 00:00", the LongMemEval date shape the packet and the reader expect. */
export function beamDate(anchor: string): string {
  const m = /^([A-Za-z]+)-(\d{1,2})-(\d{4})$/.exec(anchor.trim());
  const mon = m ? MONTHS.indexOf(m[1]!.toLowerCase()) : -1;
  if (!m || mon < 0) throw new Error(`Unreadable BEAM time anchor: ${anchor}`);
  const day = Number(m[2]);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${m[3]}/${pad(mon + 1)}/${pad(day)} (${DAYS[new Date(Date.UTC(Number(m[3]), mon, day)).getUTCDay()]}) 00:00`;
}

/** The sessions a model sees: dated, markers already off, ids opaque (chat-1, chat-2, ...). */
export const beamSessions = (c: BeamConversation): Session[] =>
  c.sessions.map((s, i) => ({ id: `chat-${i + 1}`, date: beamDate(s.anchor), turns: s.turns.map(({ role, content }) => ({ role, content })) }));

/** The expected answer: BEAM names it differently per ability. */
const answerOf = (q: Record<string, unknown>) => String(q.ideal_response ?? q.ideal_answer ?? q.answer ?? q.ideal_summary ?? q.expected_compliance ?? "");

/** Every chat id a question names as its source, wherever it sits (a list, or lists under keys). */
const ids = (v: unknown): number[] => (typeof v === "number" ? [v] : Array.isArray(v) ? v.flatMap(ids) : v && typeof v === "object" ? Object.values(v).flatMap(ids) : []);

export function beamQuestions(c: BeamConversation): Question[] {
  const sessions = beamSessions(c);
  const where = new Map<number, string>();
  c.sessions.forEach((s, i) => s.turns.forEach((t, j) => where.set(t.id, `chat-${i + 1}#${j}`)));
  // Asked after the last session, on its day: BEAM gives questions no date of their own.
  const asked = sessions.at(-1)!.date!;
  const seen = new Map<string, number>();
  return c.questions.map((q) => {
    const n = seen.get(q.category) ?? 0;
    seen.set(q.category, n + 1);
    const turns = [...new Set(ids(q.source_chat_ids).map((id) => where.get(id)).filter((k): k is string => !!k))];
    return {
      id: `beam-${c.split}-${c.conversation_id}-${q.category}-${n}`,
      type: q.category,
      question: q.question,
      date: asked,
      answer: answerOf(q),
      rubric: q.rubric,
      abstention: q.category === "abstention",
      sessions,
      historyKey: `beam-${c.split}-${c.conversation_id}`,
      evidence: { sessions: [...new Set(turns.map((k) => k.slice(0, k.indexOf("#"))))], turns },
    };
  });
}

/** The split's conversation ids in a seeded order, fixed before any run: the first n are the ones a run of n takes. */
export function beamOrder(ids: string[], seed = BEAM_SEED): string[] {
  const order = [...ids].sort((a, b) => Number(a) - Number(b) || a.localeCompare(b));
  let a = seed >>> 0;
  const rand = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), a | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  for (let i = order.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [order[i], order[j]] = [order[j]!, order[i]!];
  }
  return order;
}

/** The conversations a run takes: the ones named, else the first `limit` in the seeded order, else all of them in that order. */
export function pickConversations(all: BeamConversation[], o: { conversations?: string[]; limit?: number }): BeamConversation[] {
  const byId = new Map(all.map((c) => [c.conversation_id, c]));
  if (o.conversations?.length) {
    const missing = o.conversations.filter((id) => !byId.has(id));
    if (missing.length) throw new Error(`No BEAM conversation ${missing.join(", ")} in this split. Ids: ${[...byId.keys()].join(", ")}`);
    return o.conversations.map((id) => byId.get(id)!);
  }
  return beamOrder([...byId.keys()])
    .slice(0, o.limit ?? all.length)
    .map((id) => byId.get(id)!);
}
