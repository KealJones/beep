// The offers ledger. The model owns its offers: it records the ones a reply makes, and marks them done, partly done,
// declined, replaced or brought up again, through one tool (OFFERS_TOOL) it calls in the same response as its text. The
// calls are kept on the reply turn in the log, so the ledger is derived from the log: a record per offer, in the order
// they were made, with an append-only list of what happened to it. No word lists or grammar cues decide anything here.
// The user's taps (keep it, reopen) are events too. A clock archives offers nobody has made or brought up in a while.
// See docs/architecture.md, "The offers ledger" and "Open loops and the archive".

import type { Session, TurnRef } from "./chat.ts";
import { sessionsOf, type LogTurn } from "./log.ts";
import { parseRef, refKey } from "./registers.ts";

/** What the model can say about an offer. */
export const MARKS = ["done", "partly-done", "declined", "replaced", "raised"] as const;
export type Mark = (typeof MARKS)[number];

/** One offers call, as the model made it and the reply turn keeps it. */
export interface OfferCall {
  /** The offers this reply makes, each one short line. They get IDs `<reply id>/<n>`, in order. */
  make?: string[];
  /** Statuses for offers already made (or made in this call: `by` can be a place in `make`). */
  mark?: { id: string; status: Mark; note?: string; by?: string | number }[];
}

/** The tool's definition, the same in every entry point. Core's runTurn records its calls; nothing runs it. */
export const OFFERS_TOOL = {
  name: "offers",
  description:
    "Your offers to the user. Call it in the same response as your reply text. make: what this reply offers to do, one short line each (\"want me to…?\", options to pick from). " +
    "mark: offers the packet lists, by ID: done (done in this reply, whether or not they said go), partly-done (note what's left), declined, replaced (by: the new offer's ID, or its place in make, \"0\" first), raised (brought up again).",
  input_schema: {
    type: "object" as const,
    properties: {
      make: { type: "array", items: { type: "string" } },
      mark: {
        type: "array",
        items: { type: "object", properties: { id: { type: "string" }, status: { type: "string", enum: [...MARKS] }, note: { type: "string" }, by: { type: "string" } }, required: ["id", "status"] },
      },
    },
  },
};

/** A call's input as the ledger can use it, or undefined when it has neither offers to make nor marks to set. */
export function readOffersCall(input: unknown): OfferCall | undefined {
  const i = (input ?? {}) as Record<string, unknown>;
  const make = Array.isArray(i.make) ? i.make.filter((t): t is string => typeof t === "string" && t.trim() !== "").map((t) => t.trim().slice(0, 300)) : [];
  const mark = (Array.isArray(i.mark) ? i.mark : []).flatMap((m) => {
    const x = (m ?? {}) as Record<string, unknown>;
    if (typeof x.id !== "string" || !MARKS.includes(x.status as Mark)) return [];
    return [{ id: x.id, status: x.status as Mark, ...(typeof x.note === "string" && x.note.trim() ? { note: x.note.trim().slice(0, 300) } : {}), ...(typeof x.by === "string" || typeof x.by === "number" ? { by: x.by } : {}) }];
  });
  return make.length || mark.length ? { ...(make.length ? { make } : {}), ...(mark.length ? { mark } : {}) } : undefined;
}

/**
 * What can happen to an offer. `open` starts every record. The model's marks: done, partly-done, declined, replaced,
 * raised. The clock: archived. The user's taps: kept, unkept, reopened. Ledgers from before the tool also hold older
 * statuses (taken, dismissed, mentioned, last-call and the rest), read as their nearest new one.
 */
export type OfferStatus = "open" | Mark | "archived" | "kept" | "unkept" | "reopened" | (string & {});

export interface OfferEvent {
  status: OfferStatus;
  /** When: the time of the turn that caused it, or of the tap. Absent for turns without times (LongMemEval's). */
  at?: string;
  /** The turn that caused it, when one did: a turn ID, or `<session id>#<index>` for a turn without one. */
  turn?: string;
  /** The model's note on a mark. */
  note?: string;
  /** On replaced: the offer that replaces it. */
  by?: string;
  /** On a tap: the last turn the ledger had read when it was made, so a rebuild replays it at the same place. */
  after?: string;
}

export interface Offer {
  /** `<reply turn>/<n>`: the reply that made it and its place among that reply's offers. Never changes. */
  id: string;
  /** The reply that made it. */
  turn: string;
  text: string;
  /** When the reply was written, when known. */
  at?: string;
  /** Its session's date, as the packet shows it. */
  date?: string;
  events: OfferEvent[];
  /** Only on an offer found by the word cues before the tool: how many of its events came from then. Those are kept as they are. */
  legacy?: number;
}

/** A tap to replay: an event, and the offer it's on. */
export type Tap = OfferEvent & { id: string };

export interface Ledger {
  version: 2;
  /** Every offer ever made, in the order they were made. */
  offers: Offer[];
  /** The last turn read, how many main-chat turns that makes, and its session. The next update reads only what's after it. */
  seen?: { turn: string; count: number; session: string };
  /** What the walk carries from one turn to the next. Bookkeeping, not statuses. */
  walk: Walk;
  /** Taps whose offer the last rebuild didn't find, kept for the next one. */
  unplaced?: Tap[];
}

interface Walk {
  /** The session of the last turn read, counted from 0. */
  session: number;
  /** That session has had a user turn. */
  asked: boolean;
  /** Per offer, the session it was last made or brought up in. */
  since: Record<string, number>;
}

/** Sessions an open offer can go without being made or brought up; then the clock archives it (unless kept). */
export const STALE_SESSIONS = 3;

export const emptyLedger = (): Ledger => ({ version: 2, offers: [], walk: { session: -1, asked: false, since: {} } });

/** Main-chat sessions from a log or from sessions; side threads aren't part of the ledger. */
const mainOf = (history: readonly Session[] | readonly LogTurn[]): Session[] =>
  (history.length && !("turns" in history[0]!) ? sessionsOf(history as LogTurn[]) : (history as Session[])).filter((s) => !s.sideThread);
const keyIn = (s: Session, i: number) => s.turns[i]?.id ?? refKey({ sessionId: s.id, turn: i });

/** Offers from before the tool, with only the events they had then. */
export const legacyOf = (ledger: Pick<Ledger, "offers">): Offer[] =>
  ledger.offers.flatMap((o) => (o.legacy === undefined ? [] : [{ ...o, events: o.events.slice(0, o.legacy) }]));

/**
 * The ledger read from the whole log: the safety valve. Taps are replayed where they were made, and `legacy` (offers from
 * before the tool) are kept as they were, ahead of the rest.
 */
export function rebuildLedger(log: readonly Session[] | readonly LogTurn[], taps: readonly Tap[] = [], legacy: readonly Offer[] = []): Ledger {
  const ledger = emptyLedger();
  ledger.offers = legacy.map((o) => ({ ...o, events: [...o.events] }));
  const w = walker(ledger, mainOf(log), taps);
  w.read(0, 0);
  w.finish();
  return ledger;
}

/**
 * Catches the ledger up with the history, in place: only the turns after the last one it read. If that turn is gone or
 * moved (a pull brought in older turns, a turn was deleted), or the ledger is from before the tool, it's rebuilt from
 * the log with its taps and its older offers instead.
 */
export function updateLedger(ledger: Ledger, history: readonly Session[] | readonly LogTurn[]): Ledger {
  const main = mainOf(history);
  const old = (ledger as { version: number }).version !== 2;
  const at = old ? undefined : ledger.seen ? find(main, ledger.seen) : { s: 0, i: 0 };
  if (!at) {
    // A ledger from before the tool: its offers and their events stay, and new offers only come from the tool.
    const legacy = old ? ledger.offers.map((o) => ({ ...o, legacy: o.events.length })) : legacyOf(ledger);
    const fresh = rebuildLedger(main, old ? (ledger.unplaced ?? []) : tapsOf(ledger), legacy);
    for (const k of Object.keys(ledger)) delete (ledger as unknown as Record<string, unknown>)[k];
    Object.assign(ledger, fresh);
    return ledger;
  }
  walker(ledger, main).read(at.s, at.i);
  return ledger;
}

/** Where to pick up after `seen`, or undefined when it isn't where the ledger left it. */
function find(main: Session[], seen: NonNullable<Ledger["seen"]>): { s: number; i: number } | undefined {
  let count = main.reduce((n, s) => n + s.turns.length, 0);
  for (let s = main.length - 1; s >= 0; s--) {
    count -= main[s]!.turns.length;
    for (let i = main[s]!.turns.length - 1; i >= 0; i--)
      if (keyIn(main[s]!, i) === seen.turn) return main[s]!.id === seen.session && count + i + 1 === seen.count ? { s, i: i + 1 } : undefined;
  }
  return undefined;
}

const TAPS = new Set<OfferStatus>(["kept", "unkept", "fresh", "unfresh", "reopened"]);
/** Every tap in the ledger since the tool, in order, to replay in a rebuild (taps from before it stay with their offers). */
export const tapsOf = (ledger: Ledger): Tap[] => [
  ...ledger.offers.flatMap((o) => o.events.slice(o.legacy ?? 0).filter((e) => TAPS.has(e.status)).map((e) => ({ ...e, id: o.id }))),
  ...(ledger.unplaced ?? []),
];

/** Records a tap now. Catch the ledger up first, so a rebuild replays it after the same turn. False when there's no such offer. */
export function tapOffer(ledger: Ledger, id: string, status: "kept" | "unkept" | "reopened", now = new Date()): boolean {
  const offer = ledger.offers.find((o) => o.id === id);
  if (!offer) return false;
  offer.events.push({ status, at: now.toISOString(), ...(ledger.seen ? { after: ledger.seen.turn } : {}) });
  return true;
}

/** The app's taps from before the ledger. */
export interface LoopMarks {
  kept?: string[];
  fresh?: string[];
  /** As `${offer id}@${turn it closed at}`. */
  reopened?: string[];
}

/** Old taps as ledger taps, kept for the offers they were on (a rebuild keeps the ones it can't place). */
export function marksToTaps(marks: LoopMarks): Tap[] {
  const reply = (id: string) => id.slice(0, id.lastIndexOf("/"));
  return [
    ...(marks.kept ?? []).map((id) => ({ id, status: "kept" as const, after: reply(id) })),
    ...(marks.reopened ?? []).map((m) => ({ id: m.slice(0, m.indexOf("@")), status: "reopened" as const, after: m.slice(m.indexOf("@") + 1) })),
  ];
}

// ---- Reading statuses back from events.

export type LoopStatus = "open" | "done" | "declined" | "replaced" | "archived";

interface State {
  status: LoopStatus;
  closedAt?: string;
  kept: boolean;
  /** The model's latest note (a partly-done offer says what's left). */
  note?: string;
  by?: string;
  /** Replies that brought it up again. */
  raised: string[];
}
const blank = (): State => ({ status: "open", kept: false, raised: [] });
function apply(s: State, e: OfferEvent): State {
  const close = (status: LoopStatus): State => ({ ...s, status, closedAt: e.turn, ...(e.note ? { note: e.note } : {}), ...(e.by ? { by: e.by } : {}) });
  switch (e.status) {
    case "done":
    case "taken":
      return close("done");
    case "declined":
    case "dismissed":
      return close("declined");
    case "replaced":
      return close("replaced");
    case "archived":
      return close("archived");
    case "partly-done":
      return { ...s, status: "open", closedAt: undefined, ...(e.note ? { note: e.note } : {}) };
    case "reopened":
      return { ...s, status: "open", closedAt: undefined };
    case "kept":
      // Bringing one back from the archive is a "keep it": the clock never archives it again.
      return { ...s, kept: true, ...(s.status === "archived" ? { status: "open" as const, closedAt: undefined } : {}) };
    case "unkept":
      return { ...s, kept: false };
    case "raised":
    case "mentioned":
    case "last-call":
      return { ...s, raised: [...s.raised, e.turn!] };
    default:
      return s;
  }
}

// ---- The walk.

/** The walk over the ledger's records. `taps` are replayed after the turn they name, for a rebuild. */
function walker(ledger: Ledger, main: Session[], taps: readonly Tap[] = []) {
  const w = ledger.walk;
  const offers = ledger.offers;
  const index = new Map(offers.map((o, n) => [o.id, n]));
  const st = offers.map((o) => o.events.reduce(apply, blank()));
  const after = new Map<string, Tap[]>();
  const waiting = new Map<string, Tap[]>();
  const keys = taps.length ? new Set(main.flatMap((s) => s.turns.map((_, i) => keyIn(s, i)))) : undefined;
  for (const t of taps) push(after, t.after && keys!.has(t.after) ? t.after : "", t);

  const event = (n: number, e: OfferEvent) => {
    offers[n]!.events.push(e);
    st[n] = apply(st[n]!, e);
  };
  const tap = (t: Tap) => {
    const n = index.get(t.id);
    if (n === undefined) return push(waiting, t.id, t);
    const { id: _, ...e } = t;
    event(n, e);
  };
  // Offers from before the tool start their clock when the walk reaches the reply that made them.
  const legacyAt = new Map<string, string[]>();
  for (const o of offers) if (o.legacy !== undefined) push(legacyAt, o.turn, o.id);
  const make = (s: Session, key: string, time: string | undefined, text: string, k: number) => {
    const id = `${key}/${k}`;
    if (index.has(id)) return;
    const n = offers.push({ id, turn: key, text, ...(time ? { at: time } : {}), ...(s.date ? { date: s.date } : {}), events: [] }) - 1;
    index.set(id, n);
    st.push(blank());
    event(n, { status: "open", ...(time ? { at: time } : {}), turn: key });
    w.since[id] = w.session;
    for (const t of waiting.get(id) ?? []) tap(t);
    waiting.delete(id);
  };

  /** A reply: the offers it made, then its marks (which may point at what it just made). */
  const answer = (s: Session, i: number, key: string, time?: string) => {
    for (const id of legacyAt.get(key) ?? []) w.since[id] ??= w.session;
    const calls = (s.turns[i]!.offers ?? []).map(readOffersCall).filter((c): c is OfferCall => !!c);
    const made: string[] = [];
    for (const c of calls)
      for (const text of c.make ?? []) {
        made.push(`${key}/${made.length}`);
        make(s, key, time, text, made.length - 1);
      }
    for (const c of calls)
      for (const m of c.mark ?? []) {
        const n = index.get(m.id);
        if (n === undefined) continue;
        // `by` is an offer's ID, or a place in this reply's make list ("0" first): IDs always hold a "/".
        const by = typeof m.by === "number" || /^\d+$/.test(m.by ?? "") ? made[Number(m.by)] : m.by;
        event(n, { status: m.status, ...(time ? { at: time } : {}), turn: key, ...(m.note ? { note: m.note } : {}), ...(m.status === "replaced" && by ? { by } : {}) });
        // Working on it or bringing it up again restarts its clock.
        if (m.status === "raised" || m.status === "partly-done") w.since[m.id] = w.session;
      }
  };

  return {
    /** Reads the main chat from session `s0`, turn `i0` on. */
    read(s0: number, i0: number) {
      for (let s = s0; s < main.length; s++) {
        const session = main[s]!;
        if (!session.turns.length) continue;
        if (session.id !== ledger.seen?.session) (w.session++, (w.asked = false));
        for (let i = s === s0 ? i0 : 0; i < session.turns.length; i++) {
          const turn = session.turns[i]!;
          const key = keyIn(session, i);
          if (turn.role === "user") {
            // A session's first message: offers nobody has made or brought up in a while fade into the archive.
            if (!w.asked) for (const [n, o] of offers.entries()) if (stale(st[n]!, w.since[o.id], w.session)) event(n, { status: "archived", ...(turn.at ? { at: turn.at } : {}), turn: key });
            w.asked = true;
          } else answer(session, i, key, turn.at);
          ledger.seen = { turn: key, count: (ledger.seen?.count ?? 0) + 1, session: session.id };
          for (const t of after.get(key) ?? []) tap(t);
        }
      }
    },
    /** Places taps whose turn isn't in the log, and keeps the ones whose offer never turned up. */
    finish() {
      for (const t of after.get("") ?? []) tap(t);
      const left = [...waiting.values()].flat();
      if (left.length) ledger.unplaced = left;
      else delete ledger.unplaced;
    },
  };
}

/** Open, not kept, and untouched for STALE_SESSIONS sessions. */
const stale = (s: State, since: number | undefined, session: number) => s.status === "open" && !s.kept && since !== undefined && session - since >= STALE_SESSIONS;

// ---- What the app and the packet read.

/** One offer as the app and the packet read it, its turns as places in the history. */
export interface LoopState {
  /** The offer's id: its reply's turn ID and its place in it, like "20261128-140000000-k3f9/0". */
  key: string;
  text: string;
  from: TurnRef;
  date?: string;
  status: LoopStatus;
  /** Replies that brought it up again. */
  mentions: { at: TurnRef; date?: string }[];
  /** The turn that closed it: the reply that marked it, or the message whose session start archived it. */
  closedAt?: TurnRef;
  /** The user tapped "keep it" (or "bring back"): the clock never archives it. */
  kept: boolean;
  /** The model's latest note on it, like what's left of a partly done one. */
  note?: string;
  /** On a replaced one: the offer that replaces it. */
  by?: string;
}

/** Turn keys as places in `history`, and a session's date. */
function places(history: readonly Session[]) {
  let ids: Map<string, TurnRef> | undefined;
  const dates = new Map(history.map((s) => [s.id, s.date]));
  const ref = (key: string): TurnRef => {
    ids ??= new Map(history.flatMap((s) => s.turns.flatMap((t, i) => (t.id ? [[t.id, { sessionId: s.id, turn: i }] as const] : []))));
    return ids.get(key) ?? parseRef(key);
  };
  return { ref, date: (r: TurnRef) => dates.get(r.sessionId) };
}

function stateOf(o: Offer, s: State, at: ReturnType<typeof places>): LoopState {
  return {
    key: o.id,
    text: o.text,
    from: at.ref(o.turn),
    ...(o.date !== undefined ? { date: o.date } : {}),
    status: s.status,
    mentions: s.raised.map((t) => {
      const r = at.ref(t);
      return { at: r, date: at.date(r) };
    }),
    ...(s.closedAt ? { closedAt: at.ref(s.closedAt) } : {}),
    kept: s.kept,
    ...(s.note ? { note: s.note } : {}),
    ...(s.by ? { by: s.by } : {}),
  };
}

/** Every offer's state, for the sidebar and the chips under replies. */
export function loopStates(ledger: Ledger, history: readonly Session[]): LoopState[] {
  const at = places(history);
  return ledger.offers.map((o) => stateOf(o, o.events.reduce(apply, blank()), at));
}

/** The offers as a message meets them. */
export interface TurnLoops {
  /** The open offers of the newest reply that has any, from any session or day. */
  bound: LoopState[];
  /** That reply and every turn after it, oldest first: whatever was asked or changed since. */
  span: TurnRef[];
  /** Every offer still open, newest first. */
  open: LoopState[];
}

/**
 * The open offers as `message` meets them, read from a caught-up ledger (left as it is). A message that starts a session
 * doesn't see what the clock is about to archive. Whether the message takes any of them up is the model's to judge.
 */
export function turnLoops(ledger: Ledger, history: readonly Session[], currentSessionId?: string): TurnLoops {
  const main = mainOf(history);
  const at = places(history);
  const current = main.find((s) => s.id === currentSessionId && s.turns.length);
  // The session this message counts in, as the walk will count it once it's read.
  const starts = !current?.turns.some((t) => t.role === "user");
  const session = ledger.walk.session + (current && current.id === ledger.seen?.session ? 0 : 1);
  const open = ledger.offers.flatMap((o) => {
    const s = o.events.reduce(apply, blank());
    return s.status === "open" && !(starts && stale(s, ledger.walk.since[o.id], session)) ? [{ o, l: stateOf(o, s, at) }] : [];
  });
  const newest = open.at(-1)?.o.turn;
  // The same objects as in `open`, so a caller can leave them out of it.
  const bound = open.filter((x) => x.o.turn === newest).map((x) => x.l);
  const span: TurnRef[] = [];
  if (newest)
    for (let s = main.length - 1, found = false; s >= 0 && !found; s--)
      for (let i = main[s]!.turns.length - 1; i >= 0 && !found; i--) {
        span.push({ sessionId: main[s]!.id, turn: i });
        found = keyIn(main[s]!, i) === newest;
      }
  return { bound, span: newest ? span.reverse() : [], open: open.reverse().map((x) => x.l) };
}

/**
 * What marks call a turn: its turn-log ID when it has one (the web chat's), else `<session id>#<index>` (refKey).
 * IDs don't move when a pull or a 30-minute session split changes where a turn sits.
 */
export function turnKeys(history: readonly Session[]): (ref: TurnRef) => string {
  const byId = new Map(history.map((s) => [s.id, s]));
  return (ref) => byId.get(ref.sessionId)?.turns[ref.turn]?.id ?? refKey(ref);
}

const push = <K, T>(map: Map<K, T[]>, key: K, value: T) => {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
};
