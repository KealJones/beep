// "What the user has said about themselves": every user sentence the intent classifier (intent.ts) reads as a lasting
// fact, a preference, a dated event or a correction, kept as its own short dated line. A message pulls in the lines
// that share a word with it, or a word close in meaning ("siblings" → brother, sister, by the same static embedder),
// and they go into the packet in date order. So a counting question sees every sibling, not the one whole chat that
// search ranked first, and a "which came first" question sees the dates side by side. Nothing is stored: the lines
// are read off the history on every message, so they can't go stale or drift from the chats.

import { Bm25 } from "./bm25.ts";
import type { Session, TurnRef } from "./chat.ts";
import { cosine, type Embed } from "./embed.ts";
import { passageKey } from "./packet.ts";
import { readIntent, sentencesFor, type Intent, type IntentRead } from "./intent.ts";
import { contentWords, estimateTokens, type Stemmer } from "./text.ts";

export interface AboutLine {
  text: string;
  label: Intent;
  p: number;
  date?: string;
  from: TurnRef;
  /** The turn's ID as the packet shows it, so the reader can read around it. */
  key: string;
}

export interface AboutOptions {
  /** Token budget for the lines. */
  tokens: number;
  /** Lowest classifier probability a sentence needs to count. */
  minP: number;
  /** Lowest share of the message's keyword weight a line must match (BM25 score over the most it could score). */
  minCover?: number;
  /** Words this close in meaning to a message word also match (cosine), up to `k` per word. */
  expand?: { floor: number; k: number };
  stemmer?: Stemmer;
  /** Turns left out, e.g. the ones already riding along raw. */
  skip?: (ref: TurnRef) => boolean;
}

export const ABOUT_KINDS: readonly Intent[] = ["fact", "preference", "event", "ongoing", "update"];
const SPEAKER = /^([A-Z][\w.'-]*(?: [A-Z][\w.'-]*)?): /;
/** One line stays one line: a sentence longer than this is cut, keeping its opening. */
const MAX_WORDS = 40;

const reads = new WeakMap<Embed, Map<string, IntentRead | undefined>>();
/** Classifier reads, once per sentence per embedder: history sentences repeat on every message. */
function readCached(text: string, embed: Embed): IntentRead | undefined {
  let m = reads.get(embed);
  if (!m) reads.set(embed, (m = new Map()));
  if (!m.has(text)) m.set(text, readIntent(text, embed));
  return m.get(text);
}

// The classifier reads short sentences well and long ones badly: "Oh, and I should mention that I have a brother, which
// might be influencing my social circle dynamics" averages out to a request, while "I have a brother" alone is a plain
// fact. So each clause is read on its own and the sentence counts when one clause does.
const CLAUSE = /[,;:]\s+|\s[-–—]\s|\s(?=(?:which|that|but|because|so|and|although|though|since|while|cause|cuz)\s)/i;
export const clausesOf = (sentence: string) => {
  const parts = sentence.split(CLAUSE).map((c) => c.trim().replace(/^(?:which|that|but|because|so|and|although|though|since|while|cause|cuz)\s+/i, ""));
  return [sentence, ...parts.filter((c) => c.split(/\s+/).length >= 3 && c !== sentence)];
};

/** The best about-you read of a sentence over it and its clauses, or undefined when none clears minP. */
function readSentence(text: string, embed: Embed, minP: number): IntentRead | undefined {
  let best: IntentRead | undefined;
  for (const c of clausesOf(text)) {
    const r = readCached(c, embed);
    if (r && ABOUT_KINDS.includes(r.label) && r.p >= minP && (!best || r.p > best.p)) best = r;
  }
  return best;
}

/** Every user sentence in the history that says something about the user, with its date and turn. */
export function aboutLines(history: Session[], embed: Embed, minP: number, skip: (ref: TurnRef) => boolean = () => false): AboutLine[] {
  const out: AboutLine[] = [];
  for (const session of history)
    session.turns.forEach((turn, t) => {
      if (turn.role !== "user" || skip({ sessionId: session.id, turn: t })) return;
      // A turn that opens with a name ("Caroline: ...", a transcript of several people) keeps it on every line.
      const who = SPEAKER.exec(turn.content)?.[1];
      for (const text of sentencesFor(turn.content)) {
        const r = readSentence(who && text.startsWith(`${who}:`) ? text.slice(who.length + 1).trim() : text, embed, minP);
        if (r) out.push({ text: who && !text.startsWith(`${who}:`) ? `${who}: ${text}` : text, label: r.label, p: r.p, date: session.date, from: { sessionId: session.id, turn: t }, key: passageKey(session.id, t, turn) });
      }
    });
  return out;
}

/** For each query word, the other index words the static embedder puts closest to it (at floor or above), by cosine. */
export function closeWords(terms: string[], vocab: Iterable<string>, embed: Embed, { floor, k, links, discount = 1 }: ExpandOptions): Map<string, number> {
  const words = [...vocab].filter((w) => !terms.includes(w));
  const out = new Map<string, number>();
  for (const t of terms) {
    const v = embed(t);
    const named = links ? new Set(lemmas(t).flatMap((l) => links[l] ?? [])) : undefined;
    const near = words.map((w) => [w, cosine(v, embed(w))] as const).filter(([, s]) => s >= floor).sort((a, b) => b[1] - a[1]).slice(0, k);
    // With links, a word the asked word's definition names keeps its cosine; a mere neighbour is discounted.
    for (const [w, s] of near) {
      const weight = !named || lemmas(w).some((l) => named.has(l)) ? s : s * discount;
      out.set(w, Math.max(out.get(w) ?? 0, weight));
    }
  }
  return out;
}

/**
 * Word expansion settings. `links` maps a word to the words its definitions name, its synonyms and kinds (one way:
 * "sibling" names "sister", "sister" doesn't name "brother"); with it, neighbours it doesn't name count at `discount`.
 */
export interface ExpandOptions {
  floor: number;
  k: number;
  links?: Readonly<Record<string, readonly string[]>>;
  discount?: number;
  /** Chat search only: every expanded word's weight times this (1 when absent), so expansions tip ties more than they lead. */
  weight?: number;
  /** Chat search only: expand only message words in at most this share of units (absent words always qualify): the gap words, not "saturday". */
  maxDf?: number;
  /** Chat search only: the bar and the gate's absolute scores come from the plain words, so expanded words can rank a unit but can't open an empty packet. */
  plainBar?: boolean;
}

/** The word and its likely singular forms ("siblings" -> sibling, "families" -> family), for looking up links. */
const lemmas = (w: string) => [w, ...(w.endsWith("ies") ? [w.slice(0, -3) + "y"] : []), ...(w.endsWith("es") ? [w.slice(0, -2)] : []), ...(w.endsWith("s") ? [w.slice(0, -1)] : [])];

/**
 * closeWords over the words as written, then back to the index's stems: Porter's "sibl" means nothing to the
 * embedder, "siblings" does.
 */
export function closeStems(message: string, texts: string[], embed: Embed, o: ExpandOptions, stemmer?: Stemmer): Map<string, number> {
  const surface = (text: string) => text.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w && contentWords(w, stemmer).length);
  const stemOf = (w: string) => contentWords(w, stemmer)[0]!;
  const near = closeWords([...new Set(surface(message))], new Set(texts.flatMap(surface)), embed, o);
  const out = new Map<string, number>();
  const asked = new Set(surface(message).map(stemOf));
  for (const [w, s] of near) {
    const stem = stemOf(w);
    if (!asked.has(stem)) out.set(stem, Math.max(out.get(stem) ?? 0, s));
  }
  return out;
}

const clip = (text: string) => {
  const words = text.split(/\s+/);
  return words.length > MAX_WORDS ? `${words.slice(0, MAX_WORDS).join(" ")}…` : text;
};

export const aboutLine = (l: AboutLine) => `- [${l.key}] ${l.date ? `${l.date}: ` : ""}${clip(l.text)}`;

/** The about-you lines a message pulls in, ranked by keyword match (with close words), returned in date order. */
export function pickAbout(history: Session[], message: string, embed: Embed, o: AboutOptions): AboutLine[] {
  const lines = aboutLines(history, embed, o.minP, o.skip);
  if (!lines.length) return [];
  const index = new Bm25<AboutLine>();
  for (const l of lines) index.add(l, contentWords(l.text, o.stemmer));
  const terms = [...new Set(contentWords(message, o.stemmer))];
  if (!terms.length) return [];
  const extra = o.expand ? closeStems(message, lines.map((l) => l.text), embed, o.expand, o.stemmer) : undefined;
  const picked: AboutLine[] = [];
  let left = o.tokens;
  const ceiling = index.ceiling(terms);
  for (const { item, score } of index.search(terms, Infinity, extra)) {
    if (score / ceiling < (o.minCover ?? 0)) break;
    const cost = estimateTokens(`\n${aboutLine(item)}`);
    if (cost > left) continue;
    left -= cost;
    picked.push(item);
  }
  // Date order, so "which came first" and "how long between" read straight off the list.
  return picked.sort((a, b) => (a.date ?? "").localeCompare(b.date ?? "") || a.from.turn - b.from.turn);
}
