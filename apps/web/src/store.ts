// The chat's turn log in this browser, and moving older history into it (docs/architecture.md, "The turn log
// format"). The log lives in IndexedDB, which has room for a long chat; localStorage caps out around 5 MB.
// No DOM, so it tests in Node.

import { isDayId, isTurnId, legacyTurn, marksToTaps, mergeTurns, migrateDays, orderLog, rebuildLedger, tapsOf, type Ledger, type LogTurn, type LoopMarks } from "@beep/core";

type Store = Pick<Storage, "getItem" | "setItem" | "removeItem">;
type OldTurn = { role: "user" | "assistant"; content: string; topics?: string[]; date?: string };
type OldDay = { id: string; turns: OldTurn[] };

/** Where the log is kept: IndexedDB in the page (files.ts), a Map in tests. */
export interface LogDb {
  load(): Promise<unknown>;
  save(log: LogTurn[]): Promise<unknown>;
}

/** Where history was kept before the turn log: one session per calendar day. An old build still open in a tab may write it again. */
export const OLD_HISTORY_KEY = "beep:history";
/** Where a preview build of the turn log kept it, in localStorage. */
export const PREVIEW_LOG_KEY = "beep:log";

const isOldTurns = (v: unknown): v is OldTurn[] =>
  Array.isArray(v) && v.every((t) => (t?.role === "user" || t?.role === "assistant") && typeof t.content === "string");
/** Old per-day history: every day id has its date, as every build wrote it. */
const isDays = (v: unknown): v is OldDay[] => Array.isArray(v) && v.every((s) => isDayId(s?.id) && isOldTurns(s.turns));
const isLog = (v: unknown): v is LogTurn[] =>
  Array.isArray(v) && v.every((t) => isTurnId(t?.id) && typeof t.at === "string" && (t.role === "user" || t.role === "assistant") && typeof t.content === "string");

/** A log, an export, or old per-day history, as a log; null when it's none of those (or has a day without a date). */
export function asLog(data: { log?: unknown; history?: unknown }): LogTurn[] | null {
  if (isLog(data.log)) return orderLog(data.log);
  if (isDays(data.history)) return migrateDays(data.history);
  return null;
}

/**
 * Opens the log. Older copies are merged in by ID (the migration is deterministic, so merging one twice changes
 * nothing) and removed once the merged log is saved: old per-day history, including what an old build in another tab
 * wrote after the move, and a preview build's log in localStorage. If the merged log can't be saved, the old copies stay.
 * `ready` is false when the saved log couldn't be read, so the caller mustn't save over it.
 */
export async function openLog(db: LogDb, store: Store): Promise<{ log: LogTurn[]; ready: boolean; error?: string }> {
  let saved: unknown;
  try {
    saved = await db.load();
  } catch (e) {
    return { log: [], ready: false, error: `Couldn't read your chat from this browser's storage: ${e instanceof Error ? e.message : e}` };
  }
  const log = saved === undefined || saved === null ? [] : asLog({ log: saved });
  if (!log) return { log: [], ready: false, error: "The chat saved in this browser couldn't be read, so it was left as it was." };
  const parse = (key: string) => {
    try {
      return JSON.parse(store.getItem(key) ?? "null");
    } catch {
      return undefined;
    }
  };
  const merged: string[] = [];
  let error: string | undefined;
  const preview = parse(PREVIEW_LOG_KEY);
  if (isLog(preview)) (mergeTurns(log, preview), merged.push(PREVIEW_LOG_KEY));
  if (store.getItem(OLD_HISTORY_KEY) !== null) {
    const old = parse(OLD_HISTORY_KEY);
    if (isDays(old)) (mergeTurns(log, migrateDays(old)), merged.push(OLD_HISTORY_KEY));
    else error = "Some history saved before this version couldn't be read (a day without a date, or broken data), so it was left in this browser as it was. Export it from the Data tab if you need it.";
  }
  if (!merged.length) return { log, ready: true, error };
  try {
    await db.save(log);
    for (const k of merged) store.removeItem(k);
  } catch (e) {
    error = `Couldn't save the chat to this browser's storage, so the older copy was kept: ${e instanceof Error ? e.message : e}`;
  }
  return { log, ready: true, error };
}

/**
 * What to save as the log: this tab's turns plus any another tab saved since, minus the deleted ones (`gone`, by ID).
 * Throws when the saved log can't be read, so it's never written over.
 */
export function mergeSavedLog(log: readonly LogTurn[], saved: unknown, gone: ReadonlySet<string>): LogTurn[] {
  const theirs = saved === undefined || saved === null ? [] : asLog({ log: saved });
  if (!theirs) throw new Error("the chat saved in this browser couldn't be read, so it was left as it was");
  const out = log.filter((t) => !gone.has(t.id));
  mergeTurns(out, theirs.filter((t) => !gone.has(t.id)));
  return out;
}

/** The same for packets, keyed by turn ID. This tab's copy of a packet wins; saved ones under pre-log keys were moved on load. */
export function mergeSavedPackets<T extends object>(packets: T, saved: unknown, gone: ReadonlySet<string>): T {
  const theirs = Object.entries((saved as Record<string, unknown> | undefined) ?? {}).filter(([k]) => isTurnId(k));
  return Object.fromEntries([...theirs, ...Object.entries(packets)].filter(([k]) => !gone.has(k))) as T;
}

/** Old keys ("<day>#<index>", "<thread id>#<index>") → turn IDs, for the turns that had one. */
export const legacyIds = (turns: readonly LogTurn[]) => new Map(turns.flatMap((t) => (t.legacy ? [[t.legacy, t.id] as const] : [])));

/** Moves entries kept under old keys to their turn IDs, in place. An entry already under the ID wins. */
export function rekey<T>(log: readonly LogTurn[], entries: Record<string, T>) {
  for (const [old, id] of legacyIds(log)) {
    if (!(old in entries)) continue;
    entries[id] ??= entries[old]!;
    delete entries[old];
  }
}

/** The side-thread fields the move touches. */
interface ThreadLike {
  id: string;
  day: string;
  parent: string;
  after?: string;
  turns: (OldTurn | LogTurn)[];
  steps?: Record<string, unknown>;
}

/**
 * Side threads from before the turn log, in place: `parent` and `after` move from old keys to turn IDs, turns without
 * an ID get one by the migration's rule (scoped to the thread, dated by its day), and tool records kept by turn index
 * move to the message's ID.
 */
export function migrateThreads(log: readonly LogTurn[], threads: ThreadLike[]) {
  const ids = legacyIds(log);
  for (const t of threads) {
    t.parent = ids.get(t.parent) ?? t.parent;
    if (t.after) t.after = ids.get(t.after) ?? t.after;
    if (t.turns.every((x) => "id" in x && isTurnId(x.id)) || !isDayId(t.day)) continue;
    // Only turns without one get an ID (an old build may have added turns to a thread already moved).
    const turns: LogTurn[] = [];
    t.turns.forEach((x, i) => {
      const prev = turns.at(-1);
      // Dated by the turn's own day where an older build saved one (so its topics count from then), else the thread's.
      const old = x as OldTurn;
      const turn = "id" in x && isTurnId(x.id) ? x : legacyTurn(isDayId(old.date) ? old.date! : t.day, i, x.role, x.content, t.id, old.topics);
      if (turn.role === "assistant" && prev?.role === "user" && !turn.re) turn.re = prev.id;
      turns.push(turn);
    });
    if (t.steps) t.steps = Object.fromEntries(Object.entries(t.steps).map(([k, v]) => [/^\d+$/.test(k) ? (turns[Number(k)]?.id ?? k) : k, v]));
    t.turns = turns;
  }
}

/** The keys a turn's things may sit under in IndexedDB: its ID, then its old key. */
export const storeKeys = (t: LogTurn) => (t.legacy ? [t.id, t.legacy] : [t.id]);

/** Open-loop taps ("keep it", "start fresh", "reopen") saved under old `<day>#<index>` keys, moved to turn IDs, in place. */
export function rekeyLoopMarks(log: readonly LogTurn[], marks: { kept?: string[]; fresh?: string[]; reopened?: string[] }) {
  const ids = legacyIds(log);
  // A loop's key is `<turn>/<n>`; a reopen is `<loop key>@<turn it closed at>`.
  const loop = (k: string) => {
    const at = k.lastIndexOf("/");
    return at > 0 ? (ids.get(k.slice(0, at)) ?? k.slice(0, at)) + k.slice(at) : k;
  };
  const swap = (k: string) => {
    const at = k.indexOf("@");
    return at < 0 ? loop(k) : `${loop(k.slice(0, at))}@${ids.get(k.slice(at + 1)) ?? k.slice(at + 1)}`;
  };
  for (const list of ["kept", "fresh", "reopened"] as const) if (marks[list]) marks[list] = [...new Set(marks[list]!.map(swap))];
}

/** Where the "keep it", "start fresh" and "reopen" taps were kept before the offers ledger. */
export const LOOP_MARKS_KEY = "beep:loop-marks";
/** The ledger's file in the GitHub repo. */
export const OFFERS_FILE = "offers.json";

export const isLedger = (v: unknown): v is Ledger => {
  const l = v as Ledger;
  return !!l && l.version === 1 && Array.isArray(l.offers) && !!l.walk && Array.isArray(l.walk.tables);
};

/**
 * Opens the offers ledger kept next to the log. With none saved (a chat from before the ledger), it's built from the log,
 * the old taps moved in as events, and the old taps removed once it's saved. `ready` is false when the saved one couldn't
 * be read, so the caller mustn't save over it.
 */
export async function openOffers(db: { load(): Promise<unknown>; save(ledger: Ledger): Promise<unknown> }, log: readonly LogTurn[], store: Store): Promise<{ ledger: Ledger; ready: boolean; error?: string }> {
  let saved: unknown;
  try {
    saved = await db.load();
  } catch (e) {
    return { ledger: rebuildLedger(log), ready: false, error: `Couldn't read your offers from this browser's storage: ${e instanceof Error ? e.message : e}` };
  }
  if (isLedger(saved)) return { ledger: saved, ready: true };
  let marks: LoopMarks = {};
  try {
    marks = JSON.parse(store.getItem(LOOP_MARKS_KEY) ?? "{}") ?? {};
  } catch {
    // Unreadable old taps: the ledger starts without them.
  }
  rekeyLoopMarks(log, marks);
  const ledger = rebuildLedger(log, marksToTaps(marks));
  try {
    await db.save(ledger);
    store.removeItem(LOOP_MARKS_KEY);
  } catch (e) {
    return { ledger, ready: true, error: `Couldn't save your offers to this browser's storage: ${e instanceof Error ? e.message : e}` };
  }
  return { ledger, ready: true };
}

/** Another device's ledger merged in: every tap from both, replayed on a rebuild from this log. */
export function mergeOffers(local: Ledger, remote: unknown, log: readonly LogTurn[]): Ledger {
  if (!isLedger(remote)) return local;
  const seen = new Set<string>();
  const taps = [...tapsOf(local), ...tapsOf(remote)].filter((t) => {
    const k = `${t.id}|${t.status}|${t.at}|${t.after}`;
    return !seen.has(k) && seen.add(k);
  });
  // Nothing new from there: this one stands (turns a pull brought in are read on the next update).
  return taps.length === tapsOf(local).length ? local : rebuildLedger(log, taps);
}
