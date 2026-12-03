// The turn log: every message, in the format docs/architecture.md ("The turn log format") defines.
// Sessions, day headers and everything else are derived from it.

import type { Session } from "./chat.ts";
import type { OfferCall } from "./loops.ts";

/** One message in the log. Only `content` of a turn is ever shown to a model; the rest is bookkeeping. */
export interface LogTurn {
  /** Permanent: the UTC time it was written to the millisecond, then 4 base-36 characters ("20261130-142305123-k3f9"). */
  id: string;
  /** When it was written, ISO 8601 in UTC: a message when it was sent, a reply when it finished. */
  at: string;
  role: "user" | "assistant";
  content: string;
  /** On a reply: the ID of the message it answers. */
  re?: string;
  /** Only on a migrated turn: the key it had before, "<day>#<index>" (or "<side thread id>#<index>"). */
  legacy?: string;
  /** On a user turn: what the reply model said it was about, as `area / thread` names (topics.ts). Set once, with the reply. */
  topics?: string[];
  /** Said in a voice call (dictated, or read aloud for a reply). Absent means typed. Set when the turn is written. */
  voice?: boolean;
  /** On a reply: the offers tool calls its model made, as made (loops.ts reads them into the offers ledger). Set when the turn is written. */
  offers?: OfferCall[];
}

/** A turn as saved before the log: role and content, and on a user turn the topics its reply named. */
type OldTurn = { role: LogTurn["role"]; content: string; topics?: string[] };

/** A message 30 minutes or more after the turn before it starts a new session. */
export const SESSION_GAP = 30 * 60_000;

const pad = (n: number, width = 2) => String(n).padStart(width, "0");
const TAG = 36 ** 4;
const ID = /^\d{8}-\d{9}-[0-9a-z]{4}$/;
const DAY = /^(\d{4})\/(\d{2})\/(\d{2})/;

export const isTurnId = (s: unknown) => typeof s === "string" && ID.test(s);
/** A day id from before the turn log always starts with its date, like "2026/11/27 (Fri)". */
export const isDayId = (s: unknown) => typeof s === "string" && DAY.test(s);

/** An ID for a turn written at `at`. The tag is random unless given, so two browsers never need to agree first. */
export function turnId(at: Date, tag = (crypto.getRandomValues(new Uint32Array(1))[0]! % TAG).toString(36).padStart(4, "0")): string {
  const d = at;
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}-${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}${pad(d.getUTCMilliseconds(), 3)}-${tag}`;
}

/** A new turn, written now (or at `at`). */
export function newTurn(role: LogTurn["role"], content: string, at = new Date(), re?: string): LogTurn {
  return { id: turnId(at), at: at.toISOString(), role, content, ...(re ? { re } : {}) };
}

/** FNV-1a over the text, as 4 base-36 characters: the migration's stand-in for a random tag. */
function hashTag(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193) >>> 0;
  return (h % TAG).toString(36).padStart(4, "0");
}

/** UTC+14 is the earliest local time anywhere: a stand-in this far before the date's UTC midnight precedes every real turn that local day. */
const EARLIEST_ZONE = 14 * 3_600_000;

/**
 * Turn `index` of an old day session (`scope` is the day id) or side thread (`scope` is the thread id), as the
 * migration writes it. The real time was never saved, so `at` is a stand-in: midnight UTC of `day` minus 14 hours, plus
 * `index` milliseconds, which sorts before any real turn written that local day. The tag is hashed from scope, role
 * and content, so every browser migrating the same turn gets the same ID. Throws on a day id with no date.
 */
export function legacyTurn(day: string, index: number, role: LogTurn["role"], content: string, scope = day, topics?: string[]): LogTurn {
  const m = day.match(DAY);
  if (!m) throw new Error(`"${day}" isn't a dated day id.`);
  const at = new Date(Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!) - EARLIEST_ZONE + index);
  // Topics aren't hashed: they were added to a saved turn after the fact, and its ID mustn't depend on them.
  return { id: turnId(at, hashTag(`${scope}\u0000${role}\u0000${content}`)), at: at.toISOString(), role, content, legacy: `${scope}#${index}`, ...(topics?.length ? { topics } : {}) };
}

/** The day a migrated turn's stand-in time stands for, like "2026/11/27 (Fri)"; undefined for a turn that wasn't migrated. */
export function legacyDay(t: Pick<LogTurn, "at" | "legacy">): string | undefined {
  if (!t.legacy) return undefined;
  const d = new Date(Date.parse(t.at) + EARLIEST_ZONE);
  return `${d.getUTCFullYear()}/${pad(d.getUTCMonth() + 1)}/${pad(d.getUTCDate())} (${WEEKDAYS[d.getUTCDay()]})`;
}

/** Turns from an old session (a day, or a side thread), with each reply linked to the message before it. */
export function legacyTurns(day: string, turns: readonly OldTurn[], scope = day): LogTurn[] {
  const out: LogTurn[] = [];
  turns.forEach((t, i) => {
    const turn = legacyTurn(day, i, t.role, t.content, scope, Array.isArray(t.topics) ? t.topics : undefined);
    const prev = out.at(-1);
    if (t.role === "assistant" && prev?.role === "user") turn.re = prev.id;
    out.push(turn);
  });
  return out;
}

/** History saved as one session per calendar day (the format before the log), as a log. Deterministic; throws on an undated day. */
export const migrateDays = (days: readonly { id: string; turns: readonly OldTurn[] }[]): LogTurn[] =>
  orderLog(days.flatMap((s) => legacyTurns(s.id, s.turns)));

/** The log's order: by `at`, then ID, with each reply right after the message it answers. Returns a new array. */
export function orderLog(turns: readonly LogTurn[]): LogTurn[] {
  const byId = new Map(turns.map((t) => [t.id, t]));
  const own = (t: LogTurn) => `${t.at}\u0000${t.id}`;
  const key = (t: LogTurn) => {
    const asked = t.re ? byId.get(t.re) : undefined;
    return asked && !asked.re ? `${own(asked)}\u0001${own(t)}` : own(t);
  };
  return turns
    .map((t) => [key(t), t] as const)
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([, t]) => t);
}

/**
 * Adds the turns `log` doesn't have yet, keeping its order, in place. A turn is the same when its ID is. A migrated
 * exchange is also the same as one already here with the same old day, message and reply, since old builds moved
 * exchanges to other positions when they merged a pull (which changes the stand-in time in the ID).
 * Returns the turns added, and for each migrated message left out that way, the ID of its twin here.
 */
export function mergeTurns(log: LogTurn[], incoming: readonly LogTurn[]): { added: LogTurn[]; twins: Map<string, string> } {
  const have = new Set(log.map((t) => t.id));
  const oldKey = (turns: readonly LogTurn[]) => {
    const replies = new Map(turns.flatMap((t) => (t.re ? [[t.re, t] as const] : [])));
    return (t: LogTurn) => `${dayOf(t)}\u0000${t.content}\u0000${replies.get(t.id)?.content ?? ""}`;
  };
  const here = oldKey(log);
  const old = new Map(log.filter((t) => t.legacy && !t.re && t.role === "user").map((t) => [here(t), t.id]));
  const there = oldKey(incoming);
  const twins = new Map<string, string>();
  const left = new Set<string>();
  const added: LogTurn[] = [];
  for (const t of incoming) {
    if (have.has(t.id) || (t.re && left.has(t.re))) continue;
    const twin = t.legacy && t.role === "user" && !t.re ? old.get(there(t)) : undefined;
    if (twin) {
      twins.set(t.id, twin);
      left.add(t.id);
      continue;
    }
    have.add(t.id);
    added.push(t);
  }
  if (added.length) log.splice(0, log.length, ...orderLog([...log, ...added]));
  return { added, twins };
}

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/** "2026/11/30 (Mon) 14:23" in local time, or the day alone. Sorts as text, like the dates core reads. */
export function timeLabel(d: Date, withTime = true): string {
  const day = `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())} (${WEEKDAYS[d.getDay()]})`;
  return withTime ? `${day} ${pad(d.getHours())}:${pad(d.getMinutes())}` : day;
}

/** A migrated main-chat turn's old day id. */
const oldDay = (t: LogTurn) => {
  const day = t.legacy?.slice(0, t.legacy.lastIndexOf("#"));
  return day && isDayId(day) ? day : undefined;
};

/** The calendar day a turn is shown under: its old day for a migrated main-chat turn, else its local date. Display only. */
export const dayOf = (t: LogTurn) => oldDay(t) ?? timeLabel(new Date(t.at), false);

/** The log grouped by calendar day, in order of each day's first turn. Display only. */
export function byDay(log: readonly LogTurn[]): { day: string; turns: LogTurn[] }[] {
  const days = new Map<string, LogTurn[]>();
  for (const t of log) days.set(dayOf(t), [...(days.get(dayOf(t)) ?? []), t]);
  return [...days].map(([day, turns]) => ({ day, turns }));
}

/**
 * The log split into sessions at gaps of `gap` or more before a message (a reply never starts one). Each session's id is
 * its first turn's ID, its date when it started (a migrated day keeps its old day id), and its turns carry their IDs and times.
 */
export function sessionsOf(log: readonly LogTurn[], gap = SESSION_GAP): Session[] {
  const out: Session[] = [];
  let prev: LogTurn | undefined;
  for (const t of log) {
    const starts = !prev || (!t.re && Date.parse(t.at) - Date.parse(prev.at) >= gap);
    if (starts) out.push({ id: t.id, date: oldDay(t) ?? timeLabel(new Date(t.at)), turns: [] });
    out.at(-1)!.turns.push({ role: t.role, content: t.content, id: t.id, at: t.at, ...(t.topics ? { topics: t.topics } : {}), ...(t.offers ? { offers: t.offers } : {}) });
    prev = t;
  }
  return out;
}

/** The session a message at `now` continues, and how long ago its last turn was. */
export interface Current {
  session: Session;
  /** Milliseconds since its last turn. At `gap` or more, it's the chat's last session after a break, not a live one. */
  idle: number;
}

/**
 * The session holding the newest timed turn at or before `now` (a turn dated after `now`, from a clock that runs
 * ahead, is ignored). Under `gap` old it's live; older, it's still the chat's latest context, so a follow-up after a
 * break still has something to point at, and `idle` says how old it is. Sessions without times are never current.
 */
export function currentSession(history: readonly Session[], now: Date): Current | undefined {
  let newest: Session | undefined;
  let last = -Infinity;
  for (const s of history)
    for (const t of s.turns) {
      const ms = t.at ? Date.parse(t.at) : NaN;
      if (ms <= now.getTime() && ms > last) [newest, last] = [s, ms];
    }
  return newest && { session: newest, idle: now.getTime() - last };
}
