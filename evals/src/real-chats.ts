// Real long chats as recall questions: the headline check of the core bet (packet beats compaction on real chats).
// The chats are private (the kealjones/beep-eval-chats dataset, unzipped to a local folder that is never committed):
//   <dir>/picked/*.json          whole chats picked by evals/loop/pick-chats.ts (the ones that passed the window)
//   <dir>/pain/candidates.jsonl  moments found by evals/loop/pain-mine.ts ("you forgot", "actually it's the 24th")
//   <dir>/questions.jsonl        hand-written questions, when there are any: {"chat", "at", "question", "answer"}
// Each question replays its chat up to turn `at` and asks at that point, the way the web chat keeps an endless chat: the
// turns as a turn log, split into sessions at 30-minute gaps (core's sessionsOf), asked at the time of turn `at`.

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { dayLabel as coreDayLabel, estimateTokens, sessionsOf, timeLabel, turnId, type LogTurn, type Session } from "@beep/core";
import type { ExportTurn } from "./exports.ts";
import type { Question } from "./longmemeval.ts";

/** What pick-chats.ts writes for each chat (the fields read here). */
export interface PickedChat {
  source: string;
  id: string;
  title: string;
  created: string;
  turns: ExportTurn[];
  compactedAt?: number;
}

export interface HandQuestion {
  /** The picked file's name without .json (`<source>-<id>`), or the chat's id. */
  chat: string;
  /** Ask in place of turn `at`: the history is every turn before it. Absent: after the last turn. */
  at?: number;
  question: string;
  answer: string;
  /** Turn indexes that hold the answer, when labeled; they make packet recall checkable. */
  evidence?: number[];
}

export interface PainCandidate {
  kind: string;
  source: string;
  chat: string;
  index: number;
  message: string;
  before: string;
}

export function loadPicked(dir: string): Map<string, PickedChat> {
  const folder = join(dir, "picked");
  if (!existsSync(folder)) throw new Error(`No ${folder}: unzip the chats so picked/*.json is under ${dir}.`);
  const chats = new Map<string, PickedChat>();
  for (const f of readdirSync(folder).filter((f) => f.endsWith(".json")).sort()) chats.set(basename(f, ".json"), JSON.parse(readFileSync(join(folder, f), "utf8")));
  return chats;
}

const jsonl = <T>(path: string): T[] =>
  existsSync(path)
    ? readFileSync(path, "utf8")
        .split("\n")
        .filter((l) => l.trim())
        .map((l) => JSON.parse(l) as T)
    : [];

export const loadHandWritten = (dir: string) => jsonl<HandQuestion>(join(dir, "questions.jsonl"));
export const loadCandidates = (dir: string) => jsonl<PainCandidate>(join(dir, "pain", "candidates.jsonl"));

/** core's day label, the web chat's, in UTC so a replay is the same on every machine. */
export const dayLabel = (d: Date) => coreDayLabel(d, true);

/** Each turn's time: its own, else the one before it, else the chat's start. */
function times(chat: PickedChat): Date[] {
  let last = new Date(chat.created || 0);
  return chat.turns.map((t) => (last = t.time ? new Date(t.time) : last));
}

/**
 * The chat up to turn `at` as the web chat's sessions (a turn log split at 30-minute gaps), and when the question is
 * asked: the time of turn `at`. The packet arm passes that as `now`, so the current session is picked as in the app.
 * IDs are the turns' times with their index as the tag. Dates are in local time, as the web chat shows them, so the
 * packet arm sends what the app would on this machine.
 */
export function replay(chat: PickedChat, at: number): { sessions: Session[]; asked: string; date: string } {
  const when = times(chat);
  const log: LogTurn[] = [];
  for (const [i, t] of chat.turns.slice(0, at).entries()) {
    const prev = log.at(-1);
    const re = t.role === "assistant" && prev?.role === "user" ? { re: prev.id } : {};
    log.push({ id: turnId(when[i]!, (i % 36 ** 4).toString(36).padStart(4, "0")), at: when[i]!.toISOString(), role: t.role, content: t.content, ...re });
  }
  const sessions = sessionsOf(log);
  const asked = when[Math.min(at, chat.turns.length - 1)] ?? new Date(chat.created || 0);
  return { sessions, asked: asked.toISOString(), date: timeLabel(asked) };
}

function question(chat: PickedChat, key: string, id: string, at: number, ask: string, answer: string, evidence: number[] = []): Question {
  const { sessions, asked, date } = replay(chat, at);
  // Evidence turns as session#turn keys, so packet recall works the same as on LongMemEval.
  const keys: string[] = [];
  let n = 0;
  for (const s of sessions) for (const [j] of s.turns.entries()) if (evidence.includes(n++)) keys.push(`${s.id}#${j}`);
  return { id: `${key}@${at}:${id}`, historyKey: `${key}@${at}`, type: "real-chat", question: ask, date, answer, abstention: false, sessions, asked, evidence: { sessions: [...new Set(keys.map((k) => k.split("#")[0]!))], turns: keys } };
}

/** Hand-written questions, the headline set. */
export function handQuestions(chats: Map<string, PickedChat>, written: HandQuestion[]): Question[] {
  const byId = new Map([...chats].map(([key, c]) => [c.id, key]));
  return written.map((w, i) => {
    const key = chats.has(w.chat) ? w.chat : byId.get(w.chat);
    if (!key) throw new Error(`questions.jsonl line ${i + 1}: no picked chat ${w.chat}`);
    const chat = chats.get(key)!;
    return question(chat, key, `q${i + 1}`, w.at ?? chat.turns.length, w.question, w.answer, w.evidence);
  });
}

// Words that start sentences or fill them, so they can't be the one detail a question asks for.
const COMMON = new Set("this that what when where which there their they then than with from have will would could should about after before because just like into your yours also only some okay sure yeah thanks please maybe really here".split(" "));

/**
 * The one detail a turn holds that appears nowhere else in the chat (a number of two or more digits, or a capitalized
 * name), with the turn's opening words before it (three to eight), so the question can point at the message without
 * giving the detail away.
 */
function uniqueDetail(content: string, counts: Map<string, number>): { token: string; what: "number" | "name"; opening: string } | undefined {
  for (const m of content.matchAll(/(?<![\w.])(\d[\d,.]*\d|[A-Z][a-z]{3,})(?![\w])/g)) {
    const token = m[1]!;
    const before = content.slice(0, m.index).trimEnd();
    // A capitalized word right after a sentence break is just the sentence's first word.
    if (/^[A-Z]/.test(token) && (!before || /[.!?:\n]$/.test(before) || COMMON.has(token.toLowerCase()))) continue;
    if (counts.get(token.toLowerCase()) !== 1) continue;
    const words = before.split(/\s+/).filter(Boolean);
    if (words.length < 3) continue;
    return { token, what: /^\d/.test(token) ? "number" : "name", opening: words.slice(0, 8).join(" ") };
  }
}

/**
 * Free, automatic questions for when nothing is hand-written yet: from the older part of each chat (before the turn
 * where it passed the window, else its first half), up to `perChat` user turns spread evenly, each holding a number or
 * name said nowhere else in the chat. Each asks for that detail by the message's opening words, after the last turn.
 * They're lexical (the opening words are a search query in themselves), so they flatter search; hand-written ones are
 * the headline.
 */
export function clozeQuestions(chats: Map<string, PickedChat>, perChat = 5): Question[] {
  const out: Question[] = [];
  for (const [key, chat] of chats) {
    const counts = new Map<string, number>();
    for (const t of chat.turns) for (const w of t.content.match(/\d[\d,.]*\d|[A-Za-z]+/g) ?? []) counts.set(w.toLowerCase(), (counts.get(w.toLowerCase()) ?? 0) + 1);
    const older = chat.compactedAt ?? Math.floor(chat.turns.length / 2);
    const found: { i: number; opening: string; token: string; what: string }[] = [];
    for (let i = 0; i < older; i++) {
      const t = chat.turns[i]!;
      if (t.role !== "user") continue;
      const d = uniqueDetail(t.content, counts);
      if (d) found.push({ i, ...d });
    }
    const step = found.length / Math.min(perChat, found.length);
    const chosen = Array.from({ length: Math.min(perChat, found.length) }, (_, k) => found[Math.floor(k * step)]!);
    for (const c of chosen)
      out.push(question(chat, key, `cloze${c.i}`, chat.turns.length, `Earlier in this chat, in a message of mine that started "${c.opening}", I mentioned a ${c.what}. What was it?`, c.token, [c.i]));
  }
  return out;
}

/**
 * Stubs for hand-writing questions: each pain-mined failure or update in a picked chat, with what was said, the turn
 * it was said at, and an empty question and answer to fill in. Written to questions.draft.jsonl; a filled copy saved
 * as questions.jsonl becomes the headline set.
 */
export function draftQuestions(chats: Map<string, PickedChat>, candidates: PainCandidate[]): (HandQuestion & { kind: string; said: string; before: string })[] {
  const byId = new Map([...chats].map(([key, c]) => [c.id, key]));
  return candidates
    .filter((c) => ["failure", "update"].includes(c.kind) && byId.has(c.chat))
    .map((c) => ({ chat: byId.get(c.chat)!, at: c.index, question: "", answer: "", kind: c.kind, said: c.message, before: c.before }));
}

/**
 * Pads a chat with filler turns before its first, to `tokens` in all: only for pricing a real run on the committed
 * synthetic fixture before the real chats are local. Never used on real chats.
 */
export function padChat(chat: PickedChat, tokens: number): PickedChat {
  const have = estimateTokens(chat.turns.map((t) => t.content).join("\n"));
  const filler: ExportTurn[] = [];
  for (let i = 0, n = have; n < tokens; i++) {
    const user = `Filler message ${i}: notes on an unrelated errand, a grocery list and a reminder about the weekend. `.repeat(6);
    const assistant = `Filler reply ${i}: noted. Here is a longer answer about errands, lists and weekend plans, kept for sizing only. `.repeat(18);
    filler.push({ role: "user", content: user, time: chat.created }, { role: "assistant", content: assistant, time: chat.created });
    n += estimateTokens(`${user}\n${assistant}`);
  }
  const shift = filler.length;
  return { ...chat, turns: [...filler, ...chat.turns], compactedAt: chat.compactedAt === undefined ? undefined : chat.compactedAt + shift };
}
