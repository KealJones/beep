// The open-loop lifecycle, kept in the offers ledger. Every offer a reply makes gets its own record, in the order they
// were made, with an append-only list of what happened to it: made, carried into a packet, brought back, taken up,
// turned down, archived, the user's taps. Statuses are events added as turns come in, never worked out again.
//
// Ignoring an offer isn't a no (they may have cut in before it, or skimmed past it), so it comes back once, bundled with
// any others, at a natural break; then once more as a last call; then silence archives it. Silence is never a yes: only a
// clear act takes an offer up or turns it down, and every close can be undone. Archived offers stay searchable, and
// circling back to one gets a "we dug into this on <date>" line. No model calls, so the web chat, the CLI and the evals
// see the same packet. See docs/architecture.md, "Open loops and the archive" and "The offers ledger".

import type { Session, TurnRef } from "./chat.ts";
import { sessionsOf, type LogTurn } from "./log.ts";
import { declines, endsAsking, isAck, isBundle, isInterrupted, isNegative, isSmallTalk, offerWords, ownWords, parseRef, pointsAt, refKey, sentencesOf, spoken } from "./registers.ts";
import { passageKey } from "./packet.ts";
import { contentWords } from "./text.ts";

/**
 * What can happen to an offer. `taken`, `declined`, `archived` and `dismissed` close it; `reopened` (and `kept` on an
 * archived one) opens it again. `kept`, `unkept`, `fresh`, `unfresh` and `reopened` are the user's taps.
 */
export type OfferStatus =
  | "open" // made: every record's first event
  | "made-again" // a later reply made the same offer
  | "carried" // a user turn's packet carried it, to be brought up
  | "mentioned" // a reply brought it back
  | "last-call" // a reply brought it back for the last time
  | "unheard" // the reply that made it or brought it back was talked over in a voice call (`turn` is that reply)
  | "rejected" // the user rejected the reply that made it ("no, that's wrong"): still open, but nothing binds to it
  | "circled" // a reply's packet said "we dug into this" (`turn` is that reply)
  | "taken"
  | "declined"
  | "archived"
  | "dismissed"
  | "kept"
  | "unkept"
  | "fresh"
  | "unfresh"
  | "reopened";

export interface OfferEvent {
  status: OfferStatus;
  /** When: the time of the turn that caused it, or of the tap. Absent for turns without times (LongMemEval's). */
  at?: string;
  /** The turn that caused it, when one did: a turn ID, or `<session id>#<index>` for a turn without one. */
  turn?: string;
  /** On `taken` by "go" or "do all that": the reply that put it on the table and every turn after it, up to the message. */
  span?: string[];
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
  /** The reply's first line: what it landed on, for "we dug into this". */
  landed: string;
  /** What it was about: the topics of the message it answered, or that message's first line. */
  about?: string;
  /** Offer words found nowhere else in its reply or in the message before it: what a take-up in other words has to name. */
  own: string[];
  events: OfferEvent[];
}

/** A tap to replay: an event, and the offer it's on. */
export type Tap = OfferEvent & { id: string };

export interface Ledger {
  version: 1;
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
  /** Per offer, the session it was last made or brought back in. */
  since: Record<string, number>;
  /** The last reply's offers, which the next message can take up, turn down, or leave in silence. */
  reply?: { turn: string; loops: string[]; made: string[]; mentioned: string[]; ending: string[] };
  /** What the last user turn's packet carried, so the reply after it can be checked for bringing it back. */
  pending?: { turn: string; mention: string[]; lastCall: string[]; circled: string[] };
  /** Replies that made or brought back offers still open, oldest first: "go" and "do all that" bind to the last. */
  tables: { turn: string; offers: string[] }[];
}

/** The detector: the sentences of a reply that offer to do something. The one place the ledger finds offers. */
// shortcut: word cues; a classifier replaces this function once one is trained.
export function detectOffers(reply: string): string[] {
  const sentences = sentencesOf(reply.replace(/\n\s*(?:\d+[.)]|[-*•])\s[^\n]*/g, ""));
  const offers = sentences.flatMap((s, i) => {
    if (!OFFER.test(s) || s.trimEnd().endsWith(":")) return [];
    const prev = sentences[i - 1];
    if (offerWords(s).length || !prev) return [s];
    // "Just say the word." offers nothing on its own: the sentence before it is the offer, unless it already is one.
    return OFFER.test(prev) || prev.trimEnd().endsWith(":") ? [] : [`${prev} ${s}`];
  });
  // Menu items go after the sentences, so offers already in a ledger keep their numbers.
  return [...offers, ...menuItems(reply)];
}
/** A line that heads a list of things the assistant could do: "Two things I could do next:", "Want me to:". */
const MENU_HEAD = /(?:\bi (?:can|could) (?:also )?(?:do|help)\b|\bi can also\b|want me to|would you like me to)[^\n]*:\s*$/i;
/** The list items under a menu head, each one offer. */
function menuItems(reply: string): string[] {
  const out: string[] = [];
  let under = false;
  for (const line of reply.split("\n")) {
    const item = /^\s*(?:\d+[.)]|[-*•])\s+(.+)/.exec(line);
    if (item) under && out.push(item[1]!.trim());
    else if (line.trim()) under = MENU_HEAD.test(line);
  }
  return out;
}
/** A sentence where the assistant offers to do something or asks the user to say go. */
const OFFER =
  /\b(?:want me to|do you want me to|would you like me to|should i|shall i|i can also|if you(?:'d)? (?:want|like),? i(?:'ll| can| could)|say ["“']?go["”']?|just say the word|quieres que)\b/i;

export const emptyLedger = (): Ledger => ({ version: 1, offers: [], walk: { session: -1, asked: false, since: {}, tables: [] } });

/** Main-chat sessions from a log or from sessions; side threads aren't part of the ledger. */
const mainOf = (history: readonly Session[] | readonly LogTurn[]): Session[] =>
  (history.length && !("turns" in history[0]!) ? sessionsOf(history as LogTurn[]) : (history as Session[])).filter((s) => !s.sideThread);
const keyIn = (s: Session, i: number) => s.turns[i]?.id ?? refKey({ sessionId: s.id, turn: i });

/** The ledger read from the whole log. The safety valve, and how an existing chat gets its first one. Taps are replayed where they were made. */
export function rebuildLedger(log: readonly Session[] | readonly LogTurn[], taps: readonly Tap[] = []): Ledger {
  const ledger = emptyLedger();
  const main = mainOf(log);
  const w = walker(ledger, main, taps);
  w.read(0, 0);
  w.finish();
  return ledger;
}

/**
 * Catches the ledger up with the history, in place: only the turns after the last one it read. If that turn is gone or
 * moved (a pull brought in older turns, a turn was deleted), it's rebuilt from the log with its taps instead.
 */
export function updateLedger(ledger: Ledger, history: readonly Session[] | readonly LogTurn[]): Ledger {
  const main = mainOf(history);
  const at = ledger.seen ? find(main, ledger.seen) : { s: 0, i: 0 };
  if (!at) {
    const fresh = rebuildLedger(main, tapsOf(ledger));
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

/** Every tap in the ledger, in order, to replay in a rebuild. */
export const tapsOf = (ledger: Ledger): Tap[] => [
  ...ledger.offers.flatMap((o) => o.events.filter((e) => TAPS.has(e.status)).map((e) => ({ ...e, id: o.id }))),
  ...(ledger.unplaced ?? []),
];
const TAPS = new Set<OfferStatus>(["kept", "unkept", "fresh", "unfresh", "reopened"]);

/** Records a tap now. Catch the ledger up first, so a rebuild replays it after the same turn. False when there's no such offer. */
export function tapOffer(ledger: Ledger, id: string, status: "kept" | "unkept" | "fresh" | "unfresh" | "reopened", now = new Date()): boolean {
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

/** Old taps as ledger taps: "keep it" and "start fresh" from when the offer was made (as they counted), a reopen right after the close it undid. */
export function marksToTaps(marks: LoopMarks): Tap[] {
  const reply = (id: string) => id.slice(0, id.lastIndexOf("/"));
  return [
    ...(marks.kept ?? []).map((id) => ({ id, status: "kept" as const, after: reply(id) })),
    ...(marks.fresh ?? []).map((id) => ({ id, status: "fresh" as const, after: reply(id) })),
    ...(marks.reopened ?? []).map((m) => ({ id: m.slice(0, m.indexOf("@")), status: "reopened" as const, after: m.slice(m.indexOf("@") + 1) })),
  ];
}

// ---- Reading statuses back from events.

interface State {
  status: "open" | "taken" | "declined" | "archived" | "dismissed";
  closedAt?: string;
  kept: boolean;
  fresh: boolean;
  unheard: boolean;
  rejected: boolean;
  mentions: OfferEvent[];
  carried: string[];
  circled: string[];
}
const blank = (): State => ({ status: "open", kept: false, fresh: false, unheard: false, rejected: false, mentions: [], carried: [], circled: [] });
function apply(s: State, e: OfferEvent): State {
  switch (e.status) {
    case "taken":
    case "declined":
    case "archived":
    case "dismissed":
      return { ...s, status: e.status, closedAt: e.turn };
    case "reopened":
      return { ...s, status: "open", closedAt: undefined };
    case "kept":
      // Bringing one back from the archive is a "keep it": silence never archives it again.
      return { ...s, kept: true, ...(s.status === "archived" ? { status: "open" as const, closedAt: undefined } : {}) };
    case "unkept":
      return { ...s, kept: false };
    case "fresh":
      return { ...s, fresh: true };
    case "unfresh":
      return { ...s, fresh: false };
    case "mentioned":
    case "last-call":
      return { ...s, mentions: [...s.mentions, e] };
    case "unheard":
      // A talked-over reply wasn't heard: what it brought back doesn't count.
      return { ...s, unheard: true, mentions: s.mentions.filter((m) => m.turn !== e.turn) };
    case "rejected":
      return { ...s, rejected: true };
    case "carried":
      return { ...s, carried: [...s.carried, e.turn!] };
    case "circled":
      return { ...s, circled: [...s.circled, e.turn!] };
    default:
      return s;
  }
}

// ---- The walk.

/** Unanswered mentions before the last call: the first mention is gentle, the second is the last call. */
export const LAST_CALL_AFTER = 1;
/** Breaks a loop can be carried at without the reply mentioning it; then silence archives it. */
const MAX_MISSED = 2;
/** Sessions an open loop can go without being made or brought back; then silence archives it. */
const STALE_SESSIONS = 3;
/** Most offers bundled into one packet, and most archived ones it recaps. */
const MAX_BUNDLE = 3;
const MAX_CIRCLED = 2;
/** Only the newest open loops are looked at for a bundle or a repeat, so a long chat stays fast. */
const MAX_SCAN = 50;
/** A message this short (in content words) is never read as a topic change. */
const TOPIC_WORDS = 3;
/** A message that takes something up opens with one of these. */
const YES = /^\s*(?:yeah|yes|yep|yup|sure|ok(?:ay)?|alright|all right|do|go|please|pls|let'?s|sí|si|dale|claro|va|órale|orale|hazlo|haz|adelante)\b/i;
/** A message that asks for the old material: a recap, or what was said or decided before. */
const ASKS_FOR =
  /\b(?:recap|remind me|what (?:was|were|did|is|'s) (?:the|that|we|it|our|you)|what'?s the|where did we land|what we (?:found|decided|landed)|again|remember|recall|last time|earlier|before|previously|recuerdas|la última vez|otra vez)\b/i;
const NEW = "\u0000new";

/** A turn as the walk sees it: its key and time. */
interface At {
  key: string;
  time?: string;
}
interface Due {
  mention: number[];
  lastCall: number[];
  circled: number[];
  hidden: number[];
}

/**
 * The walk over the ledger's records, with what it needs in memory (statuses, the open list, words). `taps` are replayed
 * after the turn they name, for a rebuild. Everything it changes is written into the ledger as it goes.
 */
function walker(ledger: Ledger, main: Session[], taps: readonly Tap[] = []) {
  const w = ledger.walk;
  const offers = ledger.offers;
  const index = new Map(offers.map((o, n) => [o.id, n]));
  const st = offers.map((o) => o.events.reduce(apply, blank()));
  /** Open offers by creation order. Closed ones are skipped where it's read and swept out now and then, so walks stay short. */
  let open = offers.flatMap((_, n) => (st[n]!.status === "open" ? [n] : []));
  let closedSince = 0;
  const memo = new Map<number, { offer: Set<string>; own: Set<string>; topic: Set<string> }>();
  const info = (n: number) => {
    let i = memo.get(n);
    if (!i) {
      const o = offers[n]!;
      const offer = new Set(offerWords(o.text));
      memo.set(n, (i = { offer, own: new Set(o.own), topic: new Set([...offer, ...contentWords(o.landed)]) }));
    }
    return i;
  };
  // Circling back needs one of the offer's words, so those are enough to find an archived one by. Built on first use.
  let byWord: Map<string, number[]> | undefined;
  const archivedByWord = () => {
    if (!byWord) {
      byWord = new Map();
      st.forEach((s, n) => s.status === "archived" && info(n).offer.forEach((x) => push(byWord!, x, n)));
    }
    return byWord;
  };
  const after = new Map<string, Tap[]>();
  const waiting = new Map<string, Tap[]>();
  const keys = taps.length ? new Set(main.flatMap((s) => s.turns.map((_, i) => keyIn(s, i)))) : undefined;
  for (const t of taps) push(after, t.after && keys!.has(t.after) ? t.after : "", t);

  const event = (n: number, e: OfferEvent) => {
    const was = st[n]!.status;
    offers[n]!.events.push(e);
    st[n] = apply(st[n]!, e);
    if (was !== "open" && st[n]!.status === "open" && !open.includes(n)) open = [...open, n].sort((a, b) => a - b);
    if (was !== "archived" && st[n]!.status === "archived" && byWord) for (const x of info(n).offer) push(byWord, x, n);
  };
  const ev = (status: OfferStatus, at: At, more: Partial<OfferEvent> = {}): OfferEvent => ({ status, ...(at.time ? { at: at.time } : {}), turn: at.key, ...more });
  const close = (n: number, status: "taken" | "declined" | "archived", at: At, more?: Partial<OfferEvent>) => {
    const s = st[n]!;
    if (s.status === status || s.status === "taken" || s.status === "declined" || s.status === "dismissed") return;
    if (status === "archived" && s.kept) return;
    event(n, ev(status, at, more));
    if (++closedSince > 64) (open = open.filter((x) => st[x]!.status === "open")), (closedSince = 0);
  };
  const tap = (t: Tap) => {
    const n = index.get(t.id);
    if (n === undefined) return push(waiting, t.id, t);
    const { id: _, ...e } = t;
    event(n, e);
  };
  /** The newest open loops, newest first, at most MAX_SCAN. */
  const newestOpen = () => {
    const out: number[] = [];
    for (let i = open.length - 1; i >= 0 && out.length < MAX_SCAN; i--) if (st[open[i]!]!.status === "open") out.push(open[i]!);
    return out;
  };
  /** What "go" and "do all that" take up: the open offers of the newest reply that still has any, and that reply. */
  const bound = (): { turn?: string; offers: number[] } => {
    for (let i = w.tables.length - 1; i >= 0; i--) {
      const live = w.tables[i]!.offers.map((id) => index.get(id)!).filter((n) => st[n]!.status === "open" && !st[n]!.rejected);
      if (live.length) return { turn: w.tables[i]!.turn, offers: live };
    }
    return { offers: [] };
  };
  /**
   * What `text`, turn `i` of session `s`, can take up: what's bound, unless it's a "yes" to a last reply that asked
   * something of its own ("Is your dog a large breed?"). "Go" is never an answer to a question, so it still binds.
   */
  const table = (text: string, s: number, i: number): ReturnType<typeof bound> => {
    const found = bound();
    const [from, at] = i > 0 ? [main[s]!, i - 1] : [main[s - 1], (main[s - 1]?.turns.length ?? 0) - 1];
    const asked = from?.turns[at] && endsAsking(from.turns[at]!.content) && keyIn(from, at) !== found.turn;
    return asked && isAck(spoken(text)) && !/\b(?:go|do|hazlo|adelante)\b/i.test(text) ? { offers: [] } : found;
  };
  /** Keys of the turns from `from` up to the one before `message`, oldest first: what a take-up by "go" covers. */
  const since = (from: string, message: string): string[] => {
    const out: string[] = [];
    let on = false;
    for (let s = main.length - 1; s >= 0; s--)
      for (let i = main[s]!.turns.length - 1; i >= 0; i--) {
        const k = keyIn(main[s]!, i);
        if (!on) on = k === message;
        else if (out.push(k) && k === from) return out.reverse();
      }
    return [];
  };

  /** A user turn: clear acts first, then silence. `prev` is the turn right before it in its session. */
  const settle = (text: string, at: At, newSession: boolean, table: ReturnType<typeof bound>, prev?: string) => {
    const said = spoken(text);
    const last = w.reply;
    w.reply = undefined;
    if (last) {
      const words = new Set(contentWords(said));
      const yes = YES.test(ownWords(said).trim());
      for (const id of last.loops) {
        const n = index.get(id)!;
        if (st[n]!.status !== "open") continue;
        // A yes that names the offer by two of its own words.
        if (yes && hits(words, info(n).own) >= 2) close(n, "taken", at);
        else if (declines(said, offers[n]!.text)) close(n, "declined", at);
      }
      // A rejected answer is never an offer to lean on.
      if (last.turn === prev && isNegative(said)) for (const id of last.made) st[index.get(id)!]!.status === "open" && event(index.get(id)!, ev("rejected", at));
    }
    // "Do all that" takes every offer on the table, "go" the one; the table is the newest reply's, from any session or day.
    const meant = table.offers.filter((n) => pointsAt(said, offers[n]!.text));
    const takes = isBundle(said) || (isAck(said) && meant.length === 1) ? meant : [];
    if (takes.length) {
      const span = since(table.turn!, at.key);
      for (const n of takes) close(n, "taken", at, { span });
    }
    if (last) {
      if (isInterrupted(text)) {
        // A talked-over reply wasn't heard: what it made or brought back counts as unheard, and the next message isn't silence.
        for (const id of [...last.made, ...last.mentioned]) if (st[index.get(id)!]!.status === "open") event(index.get(id)!, { status: "unheard", ...(at.time ? { at: at.time } : {}), turn: last.turn });
      } else for (const id of last.ending) if (st[index.get(id)!]!.status === "open") close(index.get(id)!, "archived", at);
    }
    // Offers nobody has made or brought back in a while fade into the archive.
    if (newSession) for (const n of open.slice()) if (st[n]!.status === "open" && w.session - (w.since[offers[n]!.id] ?? 0) >= STALE_SESSIONS) close(n, "archived", at);
  };

  /** What the packet for a user turn carries. `inSession` holds the keys of its session's turns. */
  const dueAt = (text: string, heard: Set<string>, newSession: boolean, current: boolean, inSession: Set<string>, prev?: string): Due => {
    const said = new Set(contentWords(spoken(text)));
    const chat = !isAck(text) && !isBundle(text) && !isSmallTalk(text);
    const shift = !newSession && chat && said.size >= TOPIC_WORDS && hits(heard, said) === 0;
    const due: Due = { mention: [], lastCall: [], circled: [], hidden: [] };
    if (ledger.seen && (newSession || shift)) {
      const ready = newestOpen()
        .filter((n) => {
          const s = st[n]!;
          return s.mentions.length <= LAST_CALL_AFTER && s.carried.length - s.mentions.length < MAX_MISSED && !s.carried.some((t) => inSession.has(t)) && offers[n]!.turn !== prev;
        })
        // Talked-over ones first, since they were never heard; newest first otherwise (the order newestOpen gives).
        .sort((a, b) => Number(st[b]!.unheard) - Number(st[a]!.unheard))
        .slice(0, MAX_BUNDLE);
      for (const n of ready) (st[n]!.mentions.length ? due.lastCall : due.mention).push(n);
    }
    const about = (n: number) => hits(said, info(n).offer) >= 1 && hits(said, info(n).topic) >= 2;
    // A "start fresh" tap counts from now on; past replies keep the line they got.
    if (current) st.forEach((s, n) => s.fresh && s.status === "archived" && !(ASKS_FOR.test(text) && about(n)) && due.hidden.push(n));
    if (chat) {
      const seen = new Set<number>();
      for (const x of said) for (const n of archivedByWord().get(x) ?? []) seen.add(n);
      due.circled = [...seen]
        .filter((n) => st[n]!.status === "archived" && !(current && st[n]!.fresh) && !st[n]!.circled.some((t) => inSession.has(t)) && about(n))
        .sort((a, b) => b - a)
        .slice(0, MAX_CIRCLED);
    }
    return due;
  };

  /** A reply: did it bring back what its packet carried, and what offers does it make? */
  const answer = (s: Session, i: number, at: At) => {
    const turn = s.turns[i]!;
    const now: NonNullable<Walk["reply"]> = { turn: at.key, loops: [], made: [], mentioned: [], ending: [] };
    const p = w.pending;
    if (p && i > 0 && p.turn === keyIn(s, i - 1)) {
      // It counts as brought back only when it uses half the offer's words.
      const said = new Set(contentWords(spoken(turn.content)));
      for (const id of [...p.mention, ...p.lastCall]) {
        const n = index.get(id)!;
        const offer = info(n).offer;
        const lastCall = p.lastCall.includes(id);
        if (offer.size && hits(said, offer) >= Math.max(Math.min(2, offer.size), offer.size / 2)) {
          event(n, ev(lastCall ? "last-call" : "mentioned", at));
          w.since[id] = w.session;
          now.loops.push(id);
          now.mentioned.push(id);
          if (lastCall) now.ending.push(id);
        } else if (st[n]!.carried.length - st[n]!.mentions.length >= MAX_MISSED) now.ending.push(id);
      }
      for (const id of p.circled) event(index.get(id)!, ev("circled", at));
    }
    w.pending = undefined;
    const before = s.turns[i - 1]?.role === "user" ? contentWords(spoken(s.turns[i - 1]!.content)) : [];
    detectOffers(turn.content).forEach((text, k) => {
      const offer = new Set(offerWords(text));
      // The same offer made again is the same loop, not a new one.
      const again = offer.size ? newestOpen().find((n) => jaccard(info(n).offer, offer) >= 0.6) : undefined;
      if (again !== undefined) {
        const id = offers[again]!.id;
        event(again, ev("made-again", at));
        w.since[id] = w.session;
        now.mentioned = now.mentioned.filter((x) => x !== id);
        if (!now.loops.includes(id)) now.loops.push(id);
        return;
      }
      const id = `${at.key}/${k}`;
      const around = new Set([...contentWords(sentencesOf(text).reduce((c, x) => c.replace(x, ""), turn.content)), ...before]);
      const asked = s.turns[i - 1]?.role === "user" ? s.turns[i - 1]! : undefined;
      const about = asked?.topics?.length ? asked.topics[0]!.replace(/\s*\[[^\]]*\]\s*$/, "") : asked ? firstLine(spoken(asked.content), 80) : "";
      const o: Offer = { id, turn: at.key, text, ...(at.time ? { at: at.time } : {}), ...(s.date ? { date: s.date } : {}), landed: firstLine(turn.content), ...(about ? { about } : {}), own: [...offer].filter((x) => !around.has(x)), events: [] };
      const n = offers.push(o) - 1;
      index.set(id, n);
      st.push(blank());
      event(n, ev("open", at));
      open.push(n);
      w.since[id] = w.session;
      now.loops.push(id);
      now.made.push(id);
      for (const t of waiting.get(id) ?? []) tap(t);
      waiting.delete(id);
    });
    if (now.loops.length) {
      // This reply is now where its offers sit; tables with nothing open left drop out.
      const moved = new Set(now.loops);
      w.tables = w.tables.map((t) => ({ ...t, offers: t.offers.filter((id) => !moved.has(id)) })).filter((t) => t.offers.some((id) => st[index.get(id)!]!.status === "open"));
      w.tables.push({ turn: at.key, offers: [...now.loops] });
    }
    w.reply = now.loops.length || now.ending.length ? now : undefined;
  };

  return {
    /** Reads the main chat from session `s0`, turn `i0` on. */
    read(s0: number, i0: number) {
      for (let s = s0; s < main.length; s++) {
        const session = main[s]!;
        if (!session.turns.length) continue;
        if (session.id !== ledger.seen?.session) (w.session++, (w.asked = false));
        const inSession = new Set(session.turns.map((_, i) => keyIn(session, i)));
        const words = (i: number) => (i >= 0 ? contentWords(spoken(session.turns[i]!.content)) : []);
        for (let i = s === s0 ? i0 : 0; i < session.turns.length; i++) {
          const turn = session.turns[i]!;
          const at = { key: keyIn(session, i), ...(turn.at ? { time: turn.at } : {}) };
          const prev = i > 0 ? keyIn(session, i - 1) : undefined;
          if (turn.role === "user") {
            const first = !w.asked;
            w.asked = true;
            settle(turn.content, at, first, table(turn.content, s, i), prev);
            const due = dueAt(turn.content, new Set([...words(i - 2), ...words(i - 1)]), first, false, inSession, prev);
            for (const n of [...due.mention, ...due.lastCall]) event(n, ev("carried", at));
            const ids = (l: number[]) => l.map((n) => offers[n]!.id);
            w.pending = { turn: at.key, mention: ids(due.mention), lastCall: ids(due.lastCall), circled: ids(due.circled) };
          } else answer(session, i, at);
          ledger.seen = { turn: at.key, count: (ledger.seen?.count ?? 0) + 1, session: session.id };
          for (const t of after.get(at.key) ?? []) tap(t);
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
    table,
    settle,
    dueAt,
    st,
  };
}

// ---- What the app and the packet read.

export type LoopStatus = State["status"];

/** One offer as the app and the packet read it, its turns as places in the history. */
export interface LoopState {
  /** The offer's id: its reply's turn ID and its place in it, like "20261128-140000000-k3f9/0". */
  key: string;
  text: string;
  from: TurnRef;
  date?: string;
  status: LoopStatus;
  /** Each time a reply brought it back, and whether that was the last call. */
  mentions: { at: TurnRef; date?: string; lastCall: boolean }[];
  /** User turns whose packet carried it, mentioned or not. */
  offered: TurnRef[];
  /** The user turn that took it up, turned it down or archived it by silence. */
  closedAt?: TurnRef;
  /** The user tapped "keep it" (or "bring back"): silence never archives it. */
  kept: boolean;
  /** The user tapped "start fresh": while archived, its two turns stay out of the packet and search unless asked for. */
  fresh: boolean;
  /** Talked over in a voice call before it was read aloud. */
  unheard: boolean;
  /** What the reply that made the offer landed on: its first line. */
  landed: string;
  /** What it was about: the topics of the message it answered, or that message's first line. */
  about?: string;
  /** Replies whose packet said "we dug into this", after the user circled back to it while it was archived. */
  circled: TurnRef[];
}

/** What one message's packet does with the loops. */
export interface LoopsDue {
  /** Never answered: mention once, gently. */
  mention: LoopState[];
  /** Mentioned before with no answer: say it's the last time and that silence archives it. */
  lastCall: LoopState[];
  /** Archived, and the message circles back to it. */
  circled: LoopState[];
  /** Turns masked out of the packet and this turn's search: archived offers the user chose to start fresh on. */
  hidden: TurnRef[];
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
    mentions: s.mentions.map((m) => {
      const r = at.ref(m.turn!);
      return { at: r, date: at.date(r), lastCall: m.status === "last-call" };
    }),
    offered: s.carried.map(at.ref),
    ...(s.closedAt ? { closedAt: at.ref(s.closedAt) } : {}),
    kept: s.kept,
    fresh: s.fresh,
    unheard: s.unheard,
    landed: o.landed,
    ...(o.about ? { about: o.about } : {}),
    circled: s.circled.map(at.ref),
  };
}

/** Every offer's state, for the sidebar and the chips under replies. */
export function loopStates(ledger: Ledger, history: readonly Session[]): LoopState[] {
  const at = places(history);
  return ledger.offers.map((o) => stateOf(o, o.events.reduce(apply, blank()), at));
}

/** What one message does with the offers, read from a caught-up ledger (left as it was). */
export interface TurnLoops {
  due: LoopsDue;
  /** What "go" and "do all that" take up: the open offers of the newest reply that still has any. */
  bound: LoopState[];
  /** That reply and every turn after it, oldest first: a take-up means the offer with whatever was said since. */
  span: TurnRef[];
  /** Every offer still open, newest first. */
  open: LoopState[];
}

/**
 * The offers as `message` meets them: what it binds to, and, after it settles what it takes up or turns down, what its
 * packet brings back, recaps or keeps out. Reads a copy, so the ledger itself only changes once the message is in the log.
 */
export function turnLoops(ledger: Ledger, history: readonly Session[], message: string, currentSessionId?: string): TurnLoops {
  const main = mainOf(history);
  const at = places(history);
  const copy: Ledger = { ...ledger, offers: ledger.offers.map((o) => ({ ...o, events: [...o.events] })), walk: structuredClone(ledger.walk) };
  const w = walker(copy, main);
  const view = (n: number) => stateOf(copy.offers[n]!, w.st[n]!, at);
  const current = main.find((s) => s.id === currentSessionId && s.turns.length);
  const table = w.table(message, current ? main.indexOf(current) : main.length, current?.turns.length ?? 0);
  const bound = table.offers.map(view);
  const open = w.st.flatMap((s, n) => (s.status === "open" && !s.rejected ? [n] : [])).reverse().map(view);
  const span: TurnRef[] = [];
  if (table.turn)
    for (let s = main.length - 1, found = false; s >= 0 && !found; s--)
      for (let i = main[s]!.turns.length - 1; i >= 0 && !found; i--) {
        span.push({ sessionId: main[s]!.id, turn: i });
        found = keyIn(main[s]!, i) === table.turn;
      }
  span.reverse();

  const turns = current?.turns ?? [];
  const here = { key: refKey({ sessionId: current?.id ?? currentSessionId ?? NEW, turn: turns.length }) };
  const newSession = !turns.some((t) => t.role === "user");
  if (!current) copy.walk.session++;
  const prev = current ? keyIn(current, turns.length - 1) : undefined;
  w.settle(message, here, newSession, table, prev);
  const heard = new Set(turns.slice(-2).flatMap((t) => contentWords(spoken(t.content))));
  const inSession = new Set(current ? turns.map((_, i) => keyIn(current, i)) : []);
  const d = w.dueAt(message, heard, newSession, true, inSession, prev);
  const due: LoopsDue = {
    mention: d.mention.map(view),
    lastCall: d.lastCall.map(view),
    circled: d.circled.map(view),
    // An offer's material: the reply that made it and the message it answered.
    hidden: d.hidden.flatMap((n) => {
      const r = at.ref(copy.offers[n]!.turn);
      return [r, ...(r.turn > 0 ? [{ sessionId: r.sessionId, turn: r.turn - 1 }] : [])];
    }),
  };
  return { due, bound, span: table.turn ? span : [], open };
}

/** The packet's lines for what's due, or none. */
export function loopLines(due: LoopsDue): string[] {
  const out: string[] = [];
  // The reply's turn, named as the packet names turns.
  const id = (l: LoopState, turn = l.key.slice(0, l.key.lastIndexOf("/"))) => passageKey(l.from.sessionId, l.from.turn, turn.includes("#") ? undefined : { id: turn });
  const item = (l: LoopState) => `- [${id(l)}] ${l.date ?? "earlier"}${l.about ? `, about ${JSON.stringify(l.about)}` : ""}: "${l.text}"${l.unheard ? " (talked over, never heard)" : ""}`;
  const items = (ls: LoopState[]) => ls.filter((l, i) => ls.findIndex((m) => m.text === l.text) === i).map((l) => item(l));
  if (due.mention.length) {
    out.push(
      "",
      "Offers you made that the user never answered (they may have missed them; that isn't a no). If it fits, bring them up once, together, in one short sentence at the end. Skip any already handled, and don't ask for a yes or no:",
      ...items(due.mention),
    );
  }
  if (due.lastCall.length) {
    out.push(
      "",
      "Offers already brought up once with no answer. If it fits, mention them in one short sentence: say it's the last time you'll bring them up, and if nothing's said they get archived (they can come back any time):",
      ...items(due.lastCall),
    );
  }
  if (due.circled.length) {
    out.push(
      "",
      "The message circles back to something already explored and archived. Say so in a sentence, with the date and what you landed on, and offer a quick recap or starting fresh:",
      ...due.circled.map((l) => `- [${id(l)}] We dug into this on ${l.date ?? "an earlier day"} and landed on: "${l.landed}" (archived offer: "${l.text}")`),
    );
  }
  return out;
}

/** Placed in a masked turn: it stays in its unit, so the rest of the unit still reads in order. */
export const STARTED_FRESH = "[left out: the user chose to start fresh on this]";

/** The history with these turns' words swapped for STARTED_FRESH, so search can't match them or show them. */
export function maskTurns(history: Session[], hidden: TurnRef[]): Session[] {
  if (!hidden.length) return history;
  const keys = new Set(hidden.map(refKey));
  return history.map((s) =>
    hidden.some((h) => h.sessionId === s.id) ? { ...s, turns: s.turns.map((t, i) => (keys.has(refKey({ sessionId: s.id, turn: i })) ? { ...t, content: STARTED_FRESH } : t)) } : s,
  );
}

/**
 * What marks call a turn: its turn-log ID when it has one (the web chat's), else `<session id>#<index>` (refKey).
 * IDs don't move when a pull or a 30-minute session split changes where a turn sits.
 */
export function turnKeys(history: readonly Session[]): (ref: TurnRef) => string {
  const byId = new Map(history.map((s) => [s.id, s]));
  return (ref) => byId.get(ref.sessionId)?.turns[ref.turn]?.id ?? refKey(ref);
}

const hits = (said: Set<string>, words: Iterable<string>) => {
  let n = 0;
  for (const w of words) if (said.has(w)) n++;
  return n;
};
const jaccard = (a: Set<string>, b: Set<string>) => {
  const both = hits(a, b);
  return both / (a.size + b.size - both || 1);
};
const push = <K, T>(map: Map<K, T[]>, key: K, value: T) => {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
};

function firstLine(text: string, max = 200): string {
  const line = text.trim().split("\n")[0] ?? "";
  return line.length > max ? line.slice(0, max - 3) + "..." : line;
}
