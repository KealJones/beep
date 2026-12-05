// Sequence questions ("what order did I bring these up in", "which came first"). The packet's retrieved units are the few
// most relevant slices, which is the wrong shape for a question about a whole sequence: it needs every event, in chat
// order. So when a message reads like one, the packet adds a section: the first and last user turns that match it, one
// short line each with their turn IDs, and a line saying to read everything between them with search_history (without
// the tool, every match, oldest first). It's a piece of the packet, not a mode: the rest of the packet is built as
// before, since one message can ask several things.
//
// Detection is by meaning, not grammar: the message (and each of its sentences) is compared with the centroid of a few
// example ordering questions and the centroid of a few other questions about past chats, using the profile's static
// embedder. Topic words cancel out between the two centroids, so what's left is the "in what order" part.

import type { Session } from "./chat.ts";
import { cosine, type Embed } from "./embed.ts";
import { sentencesFor } from "./intent.ts";
import { tallySearch } from "./tally.ts";
import { estimateTokens, type Stemmer } from "./text.ts";

/** Example questions about an order of events. Only their meaning is used: nothing matches against their words. */
export const ORDER_EXAMPLES = [
  "What order did these things happen in?",
  "Walk me through the order in which I brought these up.",
  "Which came first?",
  "What happened first, and what came after that?",
  "Put these events in order from earliest to latest.",
  "How did this progress over time, step by step?",
  "In what sequence did we talk about these?",
  "How did my focus develop throughout our conversations, in order?",
  "List what I brought up, in the order I brought it up.",
];
/** Other questions about past chats, so a message isn't a sequence question just for asking about the past. */
export const OTHER_EXAMPLES = [
  "What did I tell you about this?",
  "How many of these did I have?",
  "What did you recommend?",
  "Can you summarize what we discussed?",
  "What was the name of that?",
  "When did that happen?",
  "What do I prefer?",
  "Can you remind me what you said in our previous conversation?",
  "Any tips or advice for this?",
  "How many have I added since I started?",
  "How long have I been doing this?",
];

/** The section's heading, word for word. */
export const SEQUENCE = "This message asks about an order of events. User turns that match it, oldest first, with their turn IDs:";
/**
 * The line under the section. With the tool, only the first and last matches are listed, so it says to read between
 * them; without it, every match is listed.
 */
export const SEQUENCE_SPAN = (first: string, last: string, canSearch = true) =>
  canSearch
    ? `These are only the first and last matches, not the whole list. Before answering, read everything between them with search_history from [${first}] to [${last}].`
    : `Every match above lies between [${first}] and [${last}]; it may not be every event.`;

const centroid = (embed: Embed, texts: readonly string[]): Float32Array => {
  const vs = texts.map((t) => embed(t));
  const m = new Float32Array(vs[0]!.length);
  for (const v of vs) v.forEach((x, i) => (m[i]! += x));
  const n = Math.hypot(...m) || 1;
  return m.map((x) => x / n);
};
const centroids = new WeakMap<Embed, { order: Float32Array; other: Float32Array }>();

/**
 * How much a message reads like a sequence question: for the whole message and each of its sentences, its cosine to the
 * ordering centroid less its cosine to the other-questions centroid, the highest of those. Above 0 leans ordering.
 */
export function sequenceScore(message: string, embed: Embed): number {
  let c = centroids.get(embed);
  if (!c) centroids.set(embed, (c = { order: centroid(embed, ORDER_EXAMPLES), other: centroid(embed, OTHER_EXAMPLES) }));
  const parts = [...new Set([message, ...sentencesFor(message)])].filter((s) => s.trim());
  return Math.max(...parts.map((s) => {
    const v = embed(s);
    return cosine(v, c.order) - cosine(v, c.other);
  }));
}

export interface SequenceOptions {
  /** sequenceScore at or above this makes it a sequence question. */
  floor: number;
  /** Tokens for the section, lines and span together. */
  tokens: number;
  /** Words of a matching turn shown on its line. */
  words: number;
  /** Up to `k` more user turns by cosine to the message, each at `floor` or above, for events worded unlike the question. */
  recall?: { k: number; floor: number };
}

export interface SequenceEntry {
  sessionId: string;
  turn: number;
  /** The turn ID the line shows. */
  id: string;
}

/**
 * The section's lines for a message already judged a sequence question: every user turn the tally search finds for it
 * (one piece per turn, however weak: an event often shares one word with the question), then the closest by meaning,
 * kept in that order while they fit, then shown in chat order. With the tool, only the first and last of those. Empty
 * when nothing matches.
 */
export function sequenceLines(
  history: Session[],
  query: string,
  o: SequenceOptions,
  keyOf: (sessionId: string, turn: number) => string,
  currentId?: string,
  recentStart = 0,
  embed?: Embed,
  stemmer: Stemmer = "suffix",
  canSearch = true,
): { lines: string[]; entries: SequenceEntry[] } {
  const place = new Map(history.map((s, i) => [s.id, i]));
  const picks: { sessionId: string; turn: number; text: string }[] = [];
  const has = new Set<string>();
  // Turns already riding along raw don't need listing.
  const recent = (sessionId: string, turn: number) => sessionId === currentId && turn >= recentStart;
  const add = (sessionId: string, turn: number, text: string) => {
    const k = `${sessionId}#${turn}`;
    if (has.has(k) || recent(sessionId, turn)) return;
    has.add(k);
    picks.push({ sessionId, turn, text });
  };
  for (const { hit } of tallySearch(history, query, currentId, recentStart, [], undefined, stemmer, 0)) add(hit.item.sessionId, hit.item.start, hit.item.turns[0]!.content);
  if (embed && o.recall) {
    const q = embed(query);
    history
      .flatMap((s) => s.turns.map((t, i) => ({ s, t, i })))
      .filter(({ s, t, i }) => t.role === "user" && !has.has(`${s.id}#${i}`) && !recent(s.id, i))
      .map((x) => ({ ...x, sim: cosine(q, embed(x.t.content)) }))
      .filter((x) => x.sim >= o.recall!.floor)
      .sort((a, b) => b.sim - a.sim)
      .slice(0, o.recall.k)
      .forEach(({ s, i, t }) => add(s.id, i, t.content));
  }
  const line = (p: (typeof picks)[number]) => {
    const words = p.text.split(/\s+/).filter(Boolean);
    const date = history[place.get(p.sessionId)!]?.date ?? "undated";
    return `- ${date} [${keyOf(p.sessionId, p.turn)}]: ${words.slice(0, o.words).join(" ")}${words.length > o.words ? "…" : ""}`;
  };
  // Highest ranked first while they fit, then chat order: the budget keeps the best, the reader sees the sequence.
  let room = o.tokens - estimateTokens(`\n\n${SEQUENCE}\n${SEQUENCE_SPAN("t0000000", "t0000000", canSearch)}`);
  const kept: typeof picks = [];
  for (const p of picks) {
    const cost = estimateTokens(`\n${line(p)}`);
    if (cost > room) continue;
    room -= cost;
    kept.push(p);
  }
  if (!kept.length) return { lines: [], entries: [] };
  kept.sort((a, b) => place.get(a.sessionId)! - place.get(b.sessionId)! || a.turn - b.turn);
  // With the tool, a partial list read as the whole answer (BEAM-500K conv 7: no searches with it, 1.5 without), so
  // only the two ends go in and the reader reads the stretch between them.
  if (canSearch && kept.length > 2) kept.splice(1, kept.length - 2);
  const entries = kept.map((p) => ({ sessionId: p.sessionId, turn: p.turn, id: keyOf(p.sessionId, p.turn) }));
  return { lines: [...kept.map(line), SEQUENCE_SPAN(entries[0]!.id, entries.at(-1)!.id, canSearch)], entries };
}
