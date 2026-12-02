// The open-loop lifecycle: what happens to an offer the user never answered. Ignoring an offer isn't a no (they may have
// cut in before it, or skimmed past it), so it comes back once, bundled with any others, at a natural break; then once
// more as a last call; then silence archives it. Silence is never a yes: only a clear act takes an offer up or turns it
// down, and every close can be undone. Archived offers stay searchable, and circling back to one gets a "we dug into this
// on <date>" line. All of it is worked out from the history every turn, with no model calls, so the web chat and the
// evals see the same packet. See docs/architecture.md, "Open loops and the archive".

import type { Session, TurnRef } from "./chat.ts";
import { buildRegisters, declines, isAck, isBundle, isInterrupted, isSmallTalk, offerWords, refKey, spoken, type Loop, type Registers } from "./registers.ts";
import { contentWords } from "./text.ts";

export type LoopStatus = "open" | "taken" | "declined" | "archived";

export interface LoopState {
  /** Stable id for the app's taps: the offer's turn and its place in it, like "2026/11/28 (Sat)#5/0". */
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
  /** Replies whose packet said "we dug into this", after the user circled back to it while it was archived. */
  circled: TurnRef[];
}

/** The app's taps, by LoopState.key. */
export interface LoopMarks {
  kept?: string[];
  fresh?: string[];
  /** Closes the user undid, as `${key}@${turnKey(history, closedAt)}`: that one close doesn't happen; a later one still can. */
  reopened?: string[];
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

interface Info {
  /** Creation order, for "newest first" without searching the list. */
  n: number;
  /** What the offer is about. */
  offer: Set<string>;
  /** Offer words found nowhere else in its reply or in the message before it: what a take-up has to name. */
  own: Set<string>;
  /** The offer's words plus its reply's first line, for "circling back". */
  topic: Set<string>;
  /** The session index it was last made or brought back in. */
  since: number;
}

/** The latest reply's loops, which the next user message can take up, turn down, or leave in silence. */
interface Reply {
  at: TurnRef;
  /** Offers it made (or made again) and loops it brought back. */
  loops: LoopState[];
  /** Those it brought back, with no offer sentence of its own for them. */
  mentioned: LoopState[];
  /** Loops whose time is up after this reply: a last call it gave, or a second break it skipped. */
  ending: LoopState[];
}

/**
 * Walks the history and returns every offer's state, plus what the packet for `message` should do with them.
 * Side-thread sessions are left out. `registers` lets buildPacket pass the ones it already built.
 */
export function trackLoops(history: Session[], message?: string, currentSessionId?: string, marks: LoopMarks = {}, registers?: Registers): { loops: LoopState[]; due: LoopsDue } {
  const main = history.filter((s) => !s.sideThread);
  const key = turnKeys(main);
  const regs = registers ?? buildRegisters(main, 0);
  const kept = new Set(marks.kept ?? []);
  const fresh = new Set(marks.fresh ?? []);
  const reopened = new Set(marks.reopened ?? []);
  const loops: LoopState[] = [];
  const info = new Map<LoopState, Info>();
  const owner = new Map<Loop, LoopState>();
  const offersAt = new Map<string, Loop[]>();
  const closings = new Map<string, Loop[]>();
  for (const l of regs.allLoops) {
    push(offersAt, refKey(l.from), l);
    if (l.closed) push(closings, refKey(l.closed.at), l);
  }
  const archivedByWord = new Map<string, LoopState[]>();
  /** Open loops, oldest first. Closed ones are skipped where it's read and swept out now and then, so walks stay short. */
  let open: LoopState[] = [];
  let closedSince = 0;
  let reply: Reply | undefined;
  let pending: { at: TurnRef; due: LoopsDue } | undefined;
  let session = -1;
  let older = false;

  const close = (l: LoopState, status: LoopStatus, at: TurnRef) => {
    if (l.status === status || l.status === "taken" || l.status === "declined") return;
    if (status === "archived" && l.kept) return;
    if (reopened.has(`${l.key}@${key(at)}`)) return;
    l.status = status;
    l.closedAt = at;
    if (++closedSince > 64) (open = open.filter((x) => x.status === "open")), (closedSince = 0);
    // Circling back needs one of the offer's words, so those are enough to find it by.
    if (status === "archived") for (const w of info.get(l)!.offer) push(archivedByWord, w, l);
  };

  /** The newest open loops, newest first, at most MAX_SCAN. */
  const newestOpen = () => {
    const out: LoopState[] = [];
    for (let i = open.length - 1; i >= 0 && out.length < MAX_SCAN; i--) if (open[i]!.status === "open") out.push(open[i]!);
    return out;
  };

  /** A user turn: clear acts first, then silence. */
  const settle = (text: string, at: TurnRef, newSession: boolean) => {
    const said = spoken(text);
    for (const r of closings.get(refKey(at)) ?? []) {
      const l = owner.get(r);
      if (l) close(l, r.closed!.how, at);
    }
    const last = reply;
    reply = undefined;
    if (last) {
      const words = new Set(contentWords(said));
      const yes = YES.test(said);
      for (const l of last.loops) {
        if (l.status !== "open") continue;
        // "Go" with only this on offer, or a yes that names the offer by two of its own words.
        if ((isAck(said) && last.loops.length === 1) || (yes && hits(words, info.get(l)!.own) >= 2)) close(l, "taken", at);
        else if (declines(said, l.text)) close(l, "declined", at);
      }
      if (isBundle(said)) for (const l of newestOpen()) if (l.from.sessionId === at.sessionId || l.mentions.some((m) => m.at.sessionId === at.sessionId)) close(l, "taken", at);
      if (isInterrupted(text)) {
        // A talked-over reply wasn't heard: what it brought back doesn't count, and the next message isn't silence.
        for (const l of last.mentioned) {
          l.mentions = l.mentions.filter((m) => !same(m.at, last.at));
          l.unheard = true;
        }
      } else for (const l of last.ending) if (l.status === "open") close(l, "archived", at);
    }
    // Offers nobody has made or brought back in a while fade into the archive.
    if (newSession) for (const l of open.slice()) if (l.status === "open" && session - info.get(l)!.since >= STALE_SESSIONS) close(l, "archived", at);
  };

  /** What the packet for a user turn carries. */
  const dueAt = (text: string, at: TurnRef, heard: Set<string>, newSession: boolean, current: boolean): LoopsDue => {
    const said = new Set(contentWords(spoken(text)));
    const chat = !isAck(text) && !isBundle(text) && !isSmallTalk(text);
    const shift = !newSession && chat && said.size >= TOPIC_WORDS && hits(heard, said) === 0;
    const due: LoopsDue = { mention: [], lastCall: [], circled: [], hidden: [] };
    if (older && (newSession || shift)) {
      const ready = newestOpen()
        .filter(
          (l) =>
            l.mentions.length <= LAST_CALL_AFTER &&
            l.offered.length - l.mentions.length < MAX_MISSED &&
            !l.offered.some((o) => o.sessionId === at.sessionId) &&
            !(l.from.sessionId === at.sessionId && l.from.turn === at.turn - 1),
        )
        // Talked-over ones first, since they were never heard; newest first otherwise (the order newestOpen gives).
        .sort((a, b) => Number(b.unheard) - Number(a.unheard))
        .slice(0, MAX_BUNDLE);
      for (const l of ready) (l.mentions.length ? due.lastCall : due.mention).push(l);
    }
    const about = (l: LoopState) => {
      const w = info.get(l)!;
      return hits(said, w.offer) >= 1 && hits(said, w.topic) >= 2;
    };
    // A "start fresh" tap counts from now on; past replies keep the line they got.
    if (current)
      for (const l of loops) if (l.fresh && l.status === "archived" && !(ASKS_FOR.test(text) && about(l))) due.hidden.push(...material(l));
    if (chat) {
      const seen = new Set<LoopState>();
      for (const w of said) for (const l of archivedByWord.get(w) ?? []) seen.add(l);
      due.circled = [...seen]
        .filter((l) => l.status === "archived" && !(current && l.fresh) && !l.circled.some((c) => c.sessionId === at.sessionId) && about(l))
        .sort((a, b) => info.get(b)!.n - info.get(a)!.n)
        .slice(0, MAX_CIRCLED);
    }
    return due;
  };

  for (const s of main) {
    if (s.turns.length) session++;
    const words = s.turns.map((t) => contentWords(spoken(t.content)));
    let seenUser = false;
    s.turns.forEach((turn, i) => {
      const at = { sessionId: s.id, turn: i };
      if (turn.role === "user") {
        const first = !seenUser;
        seenUser = true;
        settle(turn.content, at, first);
        const due = dueAt(turn.content, at, new Set([...(words[i - 2] ?? []), ...(words[i - 1] ?? [])]), first, false);
        for (const l of [...due.mention, ...due.lastCall]) l.offered.push(at);
        pending = { at, due };
      } else {
        const now: Reply = { at, loops: [], mentioned: [], ending: [] };
        // Did the reply bring them back? It counts only when it uses half the offer's words.
        if (pending && same(pending.at, { sessionId: s.id, turn: i - 1 })) {
          const said = new Set(words[i]);
          for (const l of [...pending.due.mention, ...pending.due.lastCall]) {
            const offer = info.get(l)!.offer;
            const lastCall = pending.due.lastCall.includes(l);
            if (offer.size && hits(said, offer) >= Math.max(Math.min(2, offer.size), offer.size / 2)) {
              l.mentions.push({ at, date: s.date, lastCall });
              info.get(l)!.since = session;
              now.loops.push(l);
              now.mentioned.push(l);
              if (lastCall) now.ending.push(l);
            } else if (l.offered.length - l.mentions.length >= MAX_MISSED) now.ending.push(l);
          }
          for (const l of pending.due.circled) l.circled.push(at);
        }
        pending = undefined;
        (offersAt.get(refKey(at)) ?? []).forEach((r, n) => {
          const offer = new Set(offerWords(r.text));
          // The same offer made again is the same loop, not a new one.
          const again = offer.size ? newestOpen().find((l) => jaccard(info.get(l)!.offer, offer) >= 0.6) : undefined;
          if (again) {
            owner.set(r, again);
            info.get(again)!.since = session;
            now.mentioned = now.mentioned.filter((l) => l !== again);
            if (!now.loops.includes(again)) now.loops.push(again);
            return;
          }
          const landed = firstLine(turn.content);
          const k = `${key(at)}/${n}`;
          const around = new Set([...contentWords(turn.content.replace(r.text, "")), ...(s.turns[i - 1]?.role === "user" ? words[i - 1]! : [])]);
          const l: LoopState = { key: k, text: r.text, from: at, date: s.date, status: "open", mentions: [], offered: [], kept: kept.has(k), fresh: fresh.has(k), unheard: !!r.unheard, landed, circled: [] };
          loops.push(l);
          open.push(l);
          owner.set(r, l);
          info.set(l, { n: loops.length, offer, own: new Set([...offer].filter((w) => !around.has(w))), topic: new Set([...offer, ...contentWords(landed)]), since: session });
          now.loops.push(l);
        });
        if (now.loops.length || now.ending.length) reply = now;
        else reply = undefined;
      }
      older = true;
    });
  }

  const none: LoopsDue = { mention: [], lastCall: [], circled: [], hidden: [] };
  if (message === undefined) return { loops, due: none };
  const current = main.find((s) => s.id === currentSessionId && s.turns.length);
  const turns = current?.turns ?? [];
  const at = { sessionId: current?.id ?? currentSessionId ?? NEW, turn: turns.length };
  const newSession = !turns.some((t) => t.role === "user");
  if (!current) session++;
  settle(message, at, newSession);
  const heard = new Set(turns.slice(-2).flatMap((t) => contentWords(spoken(t.content))));
  return { loops, due: dueAt(message, at, heard, newSession, true) };
}

/**
 * What marks call a turn: its turn-log ID when it has one (the web chat's), else `<session id>#<index>` (refKey).
 * IDs don't move when a pull or a 30-minute session split changes where a turn sits.
 */
export function turnKeys(history: readonly Session[]): (ref: TurnRef) => string {
  const byId = new Map(history.map((s) => [s.id, s]));
  return (ref) => byId.get(ref.sessionId)?.turns[ref.turn]?.id ?? refKey(ref);
}

/** The packet's lines for what's due, or none. */
export function loopLines(due: LoopsDue): string[] {
  const out: string[] = [];
  const item = (l: LoopState) => `- "${l.text}" (${l.date ?? "earlier"}${l.unheard ? ", talked over, never heard" : ""})`;
  if (due.mention.length) {
    out.push(
      "",
      "Offers you made that the user never answered (they may have missed them; that isn't a no). If it fits, bring them up once, together, in one short sentence at the end. Skip any already handled, and don't ask for a yes or no:",
      ...due.mention.map(item),
    );
  }
  if (due.lastCall.length) {
    out.push(
      "",
      "Offers already brought up once with no answer. If it fits, mention them in one short sentence: say it's the last time you'll bring them up, and if nothing's said they get archived (they can come back any time):",
      ...due.lastCall.map(item),
    );
  }
  if (due.circled.length) {
    out.push(
      "",
      "The message circles back to something already explored and archived. Say so in a sentence, with the date and what you landed on, and offer a quick recap or starting fresh:",
      ...due.circled.map((l) => `- We dug into this on ${l.date ?? "an earlier day"} and landed on: "${l.landed}" (archived offer: "${l.text}")`),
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

/** An offer's material: the reply that made it and the message it answered. */
const material = (l: LoopState): TurnRef[] => [l.from, ...(l.from.turn > 0 ? [{ sessionId: l.from.sessionId, turn: l.from.turn - 1 }] : [])];

const same = (a: TurnRef, b: TurnRef) => a.sessionId === b.sessionId && a.turn === b.turn;
const hits = (said: Set<string>, words: Iterable<string>) => {
  let n = 0;
  for (const w of words) if (said.has(w)) n++;
  return n;
};
const jaccard = (a: Set<string>, b: Set<string>) => {
  const both = hits(a, b);
  return both / (a.size + b.size - both || 1);
};
const push = <T>(map: Map<string, T[]>, key: string, value: T) => {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
};

function firstLine(text: string): string {
  const line = text.trim().split("\n")[0] ?? "";
  return line.length > 200 ? line.slice(0, 197) + "..." : line;
}
