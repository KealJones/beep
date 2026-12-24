// How the user tends to respond to the assistant: what kinds of things they take up, turn down or let pass, and why.
// The look-back (lookback.ts) notes one reaction at a time off a chat that went quiet; the counting is done here, so a
// habit is a tally over several chats and never a model's opinion of the user. Ignoring something is kept apart from
// saying no (see loops.ts), and a reason the user didn't give is marked as a guess.

import type { Session, TurnRef } from "./chat.ts";
import type { Note } from "./notes.ts";
import { estimateTokens } from "./text.ts";

/** A note's cue when it's a reaction the look-back saw: the packet shows the tally, never the note. */
export const REACTION_CUE = "reaction";
const ANSWERS = ["yes", "no", "ignored"] as const;
export type Answer = (typeof ANSWERS)[number];
export interface Reaction {
  answer: Answer;
  why?: string;
  /** The reason is the look-back's reading; the user didn't say it. */
  guess?: boolean;
}

export const REACTION_TOOL = {
  name: "reaction",
  description:
    "Note how the user responded to something the assistant offered, suggested, asked or did on its own: took it up (yes), turned it down, undid it or complained about it (no), " +
    "or carried on without responding to it at all (ignored). One call per thing. Ignored is not a no: they may not have seen it.",
  input_schema: {
    type: "object" as const,
    properties: {
      kind: {
        type: "string",
        description: "The kind of thing, general enough to come up again in another chat, in 2 to 6 words, like `closing check-in questions` or `refactors nobody asked for`. Reuse a listed kind, letter for letter, when one fits",
      },
      answer: { type: "string", enum: [...ANSWERS] },
      why: { type: "string", description: "The reason, short. Leave it out when the chat doesn't show one" },
      why_from: { type: "string", enum: ["said", "guess"], description: "said: the user gave this reason. guess: you read it from what they did" },
    },
    required: ["kind", "answer"],
  },
};

const field = (v: unknown, max: number) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, max).trim() : "");
const kindKey = (kind: string) => kind.toLowerCase();

/** A reaction call's note. Undefined when it's missing a field, or this session already has that answer for that kind: each chat counts once. */
export function reactionNote(input: Record<string, unknown>, from: TurnRef, date: string | undefined, known: readonly Note[]): Note | undefined {
  const topic = field(input.kind, 80);
  const answer = ANSWERS.find((a) => a === input.answer);
  if (!topic || !answer) return undefined;
  if (known.some((n) => n.reaction?.answer === answer && n.from.sessionId === from.sessionId && kindKey(n.topic) === kindKey(topic))) return undefined;
  const why = field(input.why, 160);
  // Only a reason marked as said is the user's; anything else is a guess.
  const guess = input.why_from !== "said";
  return { topic, value: answer, cue: REACTION_CUE, date: date?.slice(0, 10), from, reaction: { answer, ...(why ? { why, ...(guess ? { guess } : {}) } : {}) } };
}

/** Every kind of thing seen so far, so the look-back reuses the names and the tally adds up. */
export const reactionKinds = (notes: readonly Note[]): string[] => [...new Map(notes.filter((n) => n.reaction).map((n) => [kindKey(n.topic), n.topic])).values()];

export interface Habit<N extends Note = Note> {
  kind: string;
  /** The usual answer, once it's a habit; undefined while there's too little or it's mixed. */
  usual?: Answer;
  /** How many of the reactions counted (`of`) gave the answer they gave most (`top`). */
  top: Answer;
  count: number;
  of: number;
  why?: { text: string; guess: boolean };
  /** Every reaction behind it, newest first. */
  notes: N[];
}

// shortcut: picked by eye, not swept; tune once real chats have a few weeks of reactions.
/** Chats that have to show an answer before it's a habit, and its share of the reactions counted. */
const MIN_CHATS = 3;
const MIN_SHARE = 0.75;
/** Only the newest reactions count, so a habit can change. */
const RECENT = 8;

/** Reactions tallied by kind, habits first, then the most seen. */
export function habitsOf<N extends Note>(notes: readonly N[]): Habit<N>[] {
  const kinds = new Map<string, N[]>();
  for (const n of notes) if (n.reaction) kinds.set(kindKey(n.topic), [...(kinds.get(kindKey(n.topic)) ?? []), n]);
  return [...kinds.values()]
    .map((group): Habit<N> => {
      const all = group.reverse().sort((a, b) => (b.date ?? "").localeCompare(a.date ?? ""));
      const recent = all.slice(0, RECENT);
      const withAnswer = (a: Answer) => recent.filter((n) => n.reaction!.answer === a);
      const top = [...ANSWERS].sort((a, b) => withAnswer(b).length - withAnswer(a).length)[0]!;
      const hits = withAnswer(top);
      // The user's own reason beats a guess, however old.
      const from = (hits.find((n) => n.reaction!.why && !n.reaction!.guess) ?? hits.find((n) => n.reaction!.why))?.reaction;
      return {
        kind: all[0]!.topic,
        ...(hits.length >= MIN_CHATS && hits.length / recent.length >= MIN_SHARE ? { usual: top } : {}),
        top,
        count: hits.length,
        of: recent.length,
        ...(from?.why ? { why: { text: from.why, guess: !!from.guess } } : {}),
        notes: all,
      };
    })
    .sort((a, b) => Number(!!b.usual) - Number(!!a.usual) || b.count - a.count);
}

/** A habit in words, the same in the packet and the sidebar: `closing check-ins: usually ignored (3 of 4). Why: ...`. */
export function habitText(h: Habit): string {
  const why = h.why ? `. Why${h.why.guess ? " (a guess)" : ""}: ${h.why.text}` : "";
  return `${h.kind}: ${h.usual ? `usually ${h.usual}` : `${h.top} so far`} (${h.count} of ${h.of})${why}`;
}

export const HABITS =
  "How the user has tended to respond to you, counted over past chats. Use it to choose what to offer and how to put it. What they say now wins. Ignored means they didn't react, not that they said no. A usual yes is never permission: ask whenever you would have asked:";

/** The habits as packet lines, the strongest that fit in `tokens`. Reactions from chats that are gone don't count. */
export function habitLines(history: readonly Session[], notes: readonly Note[], tokens: number): string[] {
  const here = new Set(history.map((s) => s.id));
  const out: string[] = [];
  for (const h of habitsOf(notes.filter((n) => here.has(n.from.sessionId)))) {
    if (!h.usual) break;
    const line = `- ${habitText(h)}`;
    if (estimateTokens(["", HABITS, ...out, line].join("\n")) > tokens) break;
    out.push(line);
  }
  return out;
}
