// The turn log: every message, in the format docs/architecture.md ("The turn log format") defines.
// Sessions, day headers and everything else are derived from it.

import type { Session } from "./chat.ts";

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
  /** Only on a turn migrated from the per-day store: the key it had there, "<day>#<index>". */
  legacy?: string;
}

/** A message 30 minutes or more after the turn before it starts a new session. */
export const SESSION_GAP = 30 * 60_000;

const pad = (n: number, width = 2) => String(n).padStart(width, "0");
const TAG = 36 ** 4;
const ID = /^\d{8}-\d{9}-[0-9a-z]{4}$/;

export const isTurnId = (s: string) => ID.test(s);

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

/**
 * Turn `index` of an old day session, as the migration writes it: `at` is noon UTC that day plus `index` milliseconds
 * (the real time was never saved), and the ID's tag is hashed from the day, role and content, so every browser
 * migrating the same turn gets the same ID. A day id with no date in it counts from 1970-01-01, one day per `dayOrder`.
 */
export function legacyTurn(day: string, index: number, role: LogTurn["role"], content: string, dayOrder = 0): LogTurn {
  const m = day.match(/^(\d{4})\/(\d{2})\/(\d{2})/);
  const noon = m ? Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!, 12) : Date.UTC(1970, 0, 1 + dayOrder, 12);
  const at = new Date(noon + index);
  return { id: turnId(at, hashTag(`${day}\u0000${role}\u0000${content}`)), at: at.toISOString(), role, content, legacy: `${day}#${index}` };
}

/** History saved as one session per calendar day (the format before the log), as a log. Deterministic. */
export function migrateDays(days: { id: string; turns: { role: LogTurn["role"]; content: string }[] }[]): LogTurn[] {
  const out: LogTurn[] = [];
  days.forEach((s, n) => {
    let prev: LogTurn | undefined;
    s.turns.forEach((t, i) => {
      const turn = legacyTurn(s.id, i, t.role, t.content, n);
      if (t.role === "assistant" && prev?.role === "user") turn.re = prev.id;
      out.push((prev = turn));
    });
  });
  return orderLog(out);
}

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

/** Adds the turns whose IDs `log` doesn't have yet, keeping its order, in place. Returns how many were added. */
export function mergeTurns(log: LogTurn[], incoming: readonly LogTurn[]): number {
  const have = new Set(log.map((t) => t.id));
  const fresh = incoming.filter((t) => !have.has(t.id) && (have.add(t.id), true));
  if (fresh.length) log.splice(0, log.length, ...orderLog([...log, ...fresh]));
  return fresh.length;
}

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/** "2026/11/30 (Mon) 14:23" in local time, or the day alone. Sorts as text, like the dates core reads. */
export function timeLabel(d: Date, withTime = true): string {
  const day = `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())} (${WEEKDAYS[d.getDay()]})`;
  return withTime ? `${day} ${pad(d.getHours())}:${pad(d.getMinutes())}` : day;
}

/** The calendar day a turn is shown under: its old day for a migrated turn, else its local date. Display only. */
export const dayOf = (t: LogTurn) => (t.legacy ? t.legacy.slice(0, t.legacy.lastIndexOf("#")) : timeLabel(new Date(t.at), false));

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
    if (starts) out.push({ id: t.id, date: t.legacy ? dayOf(t) : timeLabel(new Date(t.at)), turns: [] });
    out.at(-1)!.turns.push({ role: t.role, content: t.content, id: t.id, at: t.at });
    prev = t;
  }
  return out;
}

/** The session still going at `now`: the one holding the newest turn, if that turn is under `gap` old. Turns without a time never count. */
export function currentSession(history: readonly Session[], now: Date, gap = SESSION_GAP): Session | undefined {
  let newest: Session | undefined;
  let last = -Infinity;
  for (const s of history) {
    const at = s.turns.at(-1)?.at;
    const ms = at ? Date.parse(at) : NaN;
    if (ms > last) [newest, last] = [s, ms];
  }
  return newest && now.getTime() - last < gap ? newest : undefined;
}

/** A character range [start, end) of one turn's content, counted as JavaScript counts string length. */
export interface Span {
  turn: string;
  start: number;
  end: number;
}

/** `from` carries on from the earlier `to`. A thread is a connected group of linked spans. */
export interface Link {
  kind: "continues";
  from: Span;
  to: Span;
}

/** "<id>:<start>-<end>". */
export const spanKey = (s: Span) => `${s.turn}:${s.start}-${s.end}`;

export function parseSpan(key: string): Span | undefined {
  const m = key.match(/^(.+):(\d+)-(\d+)$/);
  const span = m && { turn: m[1]!, start: Number(m[2]), end: Number(m[3]) };
  return span && span.start < span.end ? span : undefined;
}

export const wholeTurn = (t: LogTurn): Span => ({ turn: t.id, start: 0, end: t.content.length });

/** The span's text, or undefined when its turn isn't in the log or the range doesn't fit the turn. */
export function spanText(log: readonly LogTurn[], span: Span): string | undefined {
  const t = log.find((x) => x.id === span.turn);
  if (!t || !(0 <= span.start && span.start < span.end && span.end <= t.content.length)) return undefined;
  return t.content.slice(span.start, span.end);
}

/** A "continues" link. Check it against the log with validLink before keeping it. */
export const continues = (from: Span, to: Span): Link => ({ kind: "continues", from, to });

/** Both spans point at real text, and `to` comes first: an earlier turn, or earlier in the same turn without overlapping. */
export function validLink(log: readonly LogTurn[], link: Link): boolean {
  if (spanText(log, link.from) === undefined || spanText(log, link.to) === undefined) return false;
  const at = (s: Span) => log.findIndex((t) => t.id === s.turn);
  return at(link.to) < at(link.from) || (link.to.turn === link.from.turn && link.to.end <= link.from.start);
}
