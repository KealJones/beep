// The chat's turn log in this browser, and the one-time move from per-day history to it
// (docs/architecture.md, "The turn log format"). No DOM, so it tests in Node.

import { isTurnId, migrateDays, orderLog, type LogTurn } from "@beep/core";

type Store = Pick<Storage, "getItem" | "setItem" | "removeItem">;
type OldDay = { id: string; turns: { role: "user" | "assistant"; content: string }[] };

export const LOG_KEY = "beep:log";
/** Where history was kept before the turn log: one session per calendar day. */
export const OLD_HISTORY_KEY = "beep:history";

const isDays = (v: unknown): v is OldDay[] =>
  Array.isArray(v) && v.every((s) => typeof s?.id === "string" && Array.isArray(s.turns) && s.turns.every((t: OldDay["turns"][number]) => (t?.role === "user" || t?.role === "assistant") && typeof t.content === "string"));
const isLog = (v: unknown): v is LogTurn[] =>
  Array.isArray(v) && v.every((t) => isTurnId(t?.id) && typeof t.at === "string" && (t.role === "user" || t.role === "assistant") && typeof t.content === "string");

/** A chat as saved, an export, or old per-day history, as a log; null when it's none of those. */
export function asLog(data: { log?: unknown; history?: unknown }): LogTurn[] | null {
  if (isLog(data.log)) return orderLog(data.log);
  if (isDays(data.history)) return migrateDays(data.history);
  return null;
}

/**
 * The saved log. The first time, old per-day history becomes a log and is stored in its place: the old copy goes first,
 * so a big history doesn't need room for two, and comes back if the log can't be written.
 */
export function loadLog(store: Store): LogTurn[] {
  const parse = (key: string) => {
    try {
      return JSON.parse(store.getItem(key) ?? "null");
    } catch {
      return null;
    }
  };
  const saved = asLog({ log: parse(LOG_KEY) });
  if (saved) return saved;
  const old = store.getItem(OLD_HISTORY_KEY);
  const log = asLog({ history: parse(OLD_HISTORY_KEY) });
  // Nothing old, or something unreadable: leave it be.
  if (old === null || !log) return [];
  store.removeItem(OLD_HISTORY_KEY);
  try {
    store.setItem(LOG_KEY, JSON.stringify(log));
  } catch {
    store.setItem(OLD_HISTORY_KEY, old);
  }
  return log;
}

/** Old keys ("<day>#<index>") → turn IDs, for the turns that had one. */
export const legacyIds = (log: readonly LogTurn[]) => new Map(log.flatMap((t) => (t.legacy ? [[t.legacy, t.id] as const] : [])));

/** Moves entries kept under old keys to their turn IDs, in place. An entry already under the ID wins. */
export function rekey<T>(log: readonly LogTurn[], entries: Record<string, T>) {
  for (const [old, id] of legacyIds(log)) {
    if (!(old in entries)) continue;
    entries[id] ??= entries[old]!;
    delete entries[old];
  }
}

/** Side threads' `parent` and `after` from old keys to turn IDs, in place. */
export function rekeyThreads(log: readonly LogTurn[], threads: { parent: string; after?: string }[]) {
  const ids = legacyIds(log);
  for (const t of threads) {
    t.parent = ids.get(t.parent) ?? t.parent;
    if (t.after) t.after = ids.get(t.after) ?? t.after;
  }
}

/** The keys an exchange's things may sit under in IndexedDB: its ID, then its old key. */
export const storeKeys = (t: LogTurn) => (t.legacy ? [t.id, t.legacy] : [t.id]);
