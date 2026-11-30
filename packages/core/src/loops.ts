// The open-loop lifecycle: what happens to an offer the user never answered. Ignoring an offer isn't a no (they may have
// cut in before it, or skimmed past it), so it comes back once, bundled with any others, at a natural break; then once
// more as a last call; then silence archives it. Archived offers stay searchable, and circling back to one gets a "we dug
// into this on <date>" line. All of it is worked out from the history every turn, with no model calls, so the web chat
// and the evals see the same packet. See docs/architecture.md, "Open loops and the archive".

import type { Session, TurnRef } from "./chat.ts";
import { buildRegisters, isAck, isBundle, isNegative, isSmallTalk, refKey, type Loop, type Registers } from "./registers.ts";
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
  /** The user tapped "keep it": silence never archives it. */
  kept: boolean;
  /** The user tapped "start fresh": while archived, its material stays out of the packet unless asked for. */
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
}

/** What one message's packet does with the loops. */
export interface LoopsDue {
  /** Never answered: mention once, gently. */
  mention: LoopState[];
  /** Mentioned before with no answer: say it's the last time and that silence archives it. */
  lastCall: LoopState[];
  /** Archived, and the message circles back to it. */
  circled: LoopState[];
  /** Turns kept out of the packet and this turn's search: archived material the user chose to start fresh on. */
  hidden: TurnRef[];
}

/** Unanswered mentions before the last call: the first mention is gentle, the second is the last call. */
export const LAST_CALL_AFTER = 1;
/** Breaks a loop can be carried at without the reply mentioning it; past that it just lives in the sidebar. */
const MAX_MISSED = 2;
/** Most offers bundled into one packet, and most archived ones it recaps. */
const MAX_BUNDLE = 3;
const MAX_CIRCLED = 2;
/** A message this short (in content words) is never read as a topic change. */
const TOPIC_WORDS = 3;
/** Offer words that say it's an offer, not what it's about. */
const CUE = new Set(["want", "wanna", "quier", "say", "go", "word"]);
/** A message that asks for the old material: a recap, or what was said or decided before. */
const ASKS_FOR = /\b(?:recap|remind me|what did we|where did we land|what we (?:found|decided|landed)|remember|recall|last time|earlier|before|previously|recuerdas|la última vez)\b/i;
const NEW = "\u0000new";

/**
 * Walks the history and returns every offer's state, plus what the packet for `message` should do with them.
 * `registers` lets buildPacket pass the ones it already built.
 */
export function trackLoops(history: Session[], message?: string, currentSessionId?: string, marks: LoopMarks = {}, registers?: Registers): { loops: LoopState[]; due: LoopsDue } {
  const regs = registers ?? buildRegisters(history, 0);
  const kept = new Set(marks.kept ?? []);
  const fresh = new Set(marks.fresh ?? []);
  const loops: LoopState[] = [];
  const owner = new Map<Loop, LoopState>();
  const words = new Map<LoopState, { offer: Set<string>; topic: Set<string> }>();
  const offersAt = new Map<string, Loop[]>();
  const closings = new Map<string, Loop[]>();
  for (const l of regs.allLoops) {
    push(offersAt, refKey(l.from), l);
    if (l.closed) push(closings, refKey(l.closed.at), l);
  }
  const dateOf = new Map(history.map((s) => [s.id, s.date]));
  let pending: { at: TurnRef; due: LoopsDue } | undefined;
  let older = false;

  /** A user turn: closings, then engagement, then silence after a last call. */
  const settle = (text: string, at: TurnRef, prev: { at: TurnRef; content: string } | undefined) => {
    const close = (l: LoopState, status: LoopStatus) => {
      if (l.status === "taken" || l.status === "declined") return;
      l.status = status;
      l.closedAt = at;
    };
    for (const r of closings.get(refKey(at)) ?? []) {
      const l = owner.get(r);
      if (l) close(l, r.closed!.how);
    }
    // A reply that brought a loop back without an offer sentence ("that email offer still stands") has nothing for "go"
    // or "no" in the registers, so they settle it here.
    if (prev && !offersAt.has(refKey(prev.at))) {
      const brought = loops.filter((l) => l.mentions.some((m) => same(m.at, prev.at)));
      if (isNegative(text)) for (const l of brought) close(l, "declined");
      else if (isAck(text) && brought.length === 1) close(brought[0]!, "taken");
    }
    // Answered in their own words: the message shares at least two of the offer's words.
    const said = new Set(contentWords(text));
    for (const l of loops) if (l.status === "open" && hits(said, words.get(l)!.offer) >= Math.min(2, words.get(l)!.offer.size)) close(l, "taken");
    // Silence after the last call archives it, unless they tapped "keep it".
    for (const l of loops) if (l.status === "open" && !l.kept && l.mentions.at(-1)?.lastCall) close(l, "archived");
  };

  /** What the packet for a user turn carries. */
  const dueAt = (text: string, at: TurnRef, prev: { at: TurnRef; content: string }[], newSession: boolean, current: boolean): LoopsDue => {
    const said = new Set(contentWords(text));
    const chat = !isAck(text) && !isBundle(text) && !isSmallTalk(text);
    const heard = new Set(prev.flatMap((t) => contentWords(t.content)));
    const shift = !newSession && chat && said.size >= TOPIC_WORDS && hits(heard, said) === 0;
    const due: LoopsDue = { mention: [], lastCall: [], circled: [], hidden: [] };
    const last = prev.at(-1)?.at;
    if (older && (newSession || shift)) {
      const ready = loops
        .filter(
          (l) =>
            l.status === "open" &&
            l.mentions.length <= LAST_CALL_AFTER &&
            l.offered.length - l.mentions.length < MAX_MISSED &&
            !l.offered.some((o) => o.sessionId === at.sessionId) &&
            !(last && same(l.from, last)),
        )
        // Talked-over ones first, since they were never heard; then newest first.
        .sort((a, b) => Number(b.unheard) - Number(a.unheard) || loops.indexOf(b) - loops.indexOf(a))
        .slice(0, MAX_BUNDLE);
      for (const l of ready) (l.mentions.length ? due.lastCall : due.mention).push(l);
    }
    const about = (l: LoopState) => {
      const w = words.get(l)!;
      return hits(said, w.offer) >= 1 && hits(said, w.topic) >= 2;
    };
    for (const l of loops) {
      if (l.status !== "archived") continue;
      // A "start fresh" tap counts from now on; past replies keep the line they got.
      if (current && l.fresh) {
        if (!(ASKS_FOR.test(text) && about(l))) due.hidden.push(...material(l));
        continue;
      }
      if (chat && due.circled.length < MAX_CIRCLED && !l.circled.some((c) => c.sessionId === at.sessionId) && about(l)) due.circled.push(l);
    }
    return due;
  };

  for (const session of history) {
    session.turns.forEach((turn, i) => {
      const at = { sessionId: session.id, turn: i };
      if (turn.role === "user") {
        const prev = session.turns.slice(Math.max(0, i - 2), i).map((t, j) => ({ at: { sessionId: session.id, turn: i - Math.min(i, 2) + j }, content: t.content }));
        settle(turn.content, at, prev.at(-1));
        const first = !session.turns.slice(0, i).some((t) => t.role === "user");
        const due = dueAt(turn.content, at, prev, first, false);
        for (const l of [...due.mention, ...due.lastCall]) l.offered.push(at);
        pending = { at, due };
      } else {
        // Did the reply bring them back? It counts only when it shares half the offer's words.
        if (pending && pending.at.sessionId === session.id && pending.at.turn === i - 1) {
          const said = new Set(contentWords(turn.content));
          for (const l of [...pending.due.mention, ...pending.due.lastCall]) {
            const offer = words.get(l)!.offer;
            if (hits(said, offer) >= Math.max(Math.min(2, offer.size), offer.size / 2)) l.mentions.push({ at, date: session.date, lastCall: pending.due.lastCall.includes(l) });
          }
          for (const l of pending.due.circled) l.circled.push(at);
        }
        pending = undefined;
        (offersAt.get(refKey(at)) ?? []).forEach((r, n) => {
          const offer = new Set(contentWords(r.text).filter((w) => !CUE.has(w)));
          // The same offer made again is the same loop, not a new one.
          const again = loops.find((l) => l.status === "open" && jaccard(words.get(l)!.offer, offer) >= 0.6);
          if (again) return void owner.set(r, again);
          const landed = firstLine(turn.content);
          const l: LoopState = {
            key: `${refKey(at)}/${n}`,
            text: r.text,
            from: at,
            date: session.date,
            status: "open",
            mentions: [],
            offered: [],
            kept: kept.has(`${refKey(at)}/${n}`),
            fresh: fresh.has(`${refKey(at)}/${n}`),
            unheard: !!r.unheard,
            landed,
            circled: [],
          };
          loops.push(l);
          owner.set(r, l);
          words.set(l, { offer, topic: new Set([...offer, ...contentWords(landed)]) });
        });
      }
      older = true;
    });
  }

  const none: LoopsDue = { mention: [], lastCall: [], circled: [], hidden: [] };
  if (message === undefined) return { loops, due: none };
  const session = history.find((s) => s.id === currentSessionId);
  const turns = session?.turns ?? [];
  const at = { sessionId: session?.id ?? currentSessionId ?? NEW, turn: turns.length };
  const prev = turns.slice(-2).map((t, j) => ({ at: { sessionId: at.sessionId, turn: turns.length - Math.min(turns.length, 2) + j }, content: t.content }));
  settle(message, at, prev.at(-1));
  return { loops, due: dueAt(message, at, prev, !turns.some((t) => t.role === "user"), true) };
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

/** Whether a unit of turns holds any of these. */
export const holdsAny = (refs: TurnRef[], sessionId: string, start: number, end: number) => refs.some((r) => r.sessionId === sessionId && r.turn >= start && r.turn <= end);

/** An offer's material: the reply that made it and the message it answered. */
const material = (l: LoopState): TurnRef[] => [l.from, ...(l.from.turn > 0 ? [{ sessionId: l.from.sessionId, turn: l.from.turn - 1 }] : [])];

const same = (a: TurnRef, b: TurnRef) => a.sessionId === b.sessionId && a.turn === b.turn;
const hits = (said: Set<string>, words: Set<string>) => [...words].filter((w) => said.has(w)).length;
const jaccard = (a: Set<string>, b: Set<string>) => {
  const both = hits(a, b);
  return both / (a.size + b.size - both || 1);
};
const push = <T>(map: Map<string, T[]>, key: string, value: T) => map.set(key, [...(map.get(key) ?? []), value]);

function firstLine(text: string): string {
  const line = text.trim().split("\n")[0] ?? "";
  return line.length > 200 ? line.slice(0, 197) + "..." : line;
}
