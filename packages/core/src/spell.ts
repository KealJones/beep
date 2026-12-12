// Spelling guesses for search, with the user's own history as the dictionary. A message word the history has used is
// never touched (names, slang, project words: "Keal" stays "Keal" even though it sounds like "kale"). A word it has
// never used gets the closest word it has used: the same letters in another order first (typing too fast: "waht"),
// then the same sound (Double Metaphone: "sistr" is "sister"), then a sound one step off with the same first letter
// ("dinfrint" for "different"); a sound match must also share some letter pairs with the typed word;
// ties go to the word used most. The search keeps the word as typed too, and the packet says what it guessed.

import { doubleMetaphone } from "double-metaphone";
import { contentWords } from "./text.ts";

export interface SpellGuess {
  typed: string;
  meant: string;
}

const codes = new Map<string, [string, string]>();
const codeOf = (w: string) => {
  let c = codes.get(w);
  if (!c) codes.set(w, (c = doubleMetaphone(w) as [string, string]));
  return c;
};
const sorted = (w: string) => [...w].sort().join("");
// Stretched words ("yesssss", "yooooo"): runs of three or more become two, then one.
const squashes = (w: string) => [...new Set([w.replace(/(.)\1{2,}/g, "$1$1"), w.replace(/(.)\1+/g, "$1")])];

// Letter-pair overlap (Dice): a sound match also has to look somewhat like the typed word, or gibberish finds one
// ("zyxwv" sounds one step from "six" and shares no letter pair with it).
const pairs = (w: string) => Array.from({ length: Math.max(0, w.length - 1) }, (_, i) => w.slice(i, i + 2));
function dice(a: string, b: string): number {
  const pa = pairs(a);
  const pb = pairs(b);
  const left = [...pb];
  let shared = 0;
  for (const p of pa) {
    const i = left.indexOf(p);
    if (i >= 0) (shared++, left.splice(i, 1));
  }
  return pa.length + pb.length ? (2 * shared) / (pa.length + pb.length) : 0;
}
const MIN_DICE = 0.2;

function oneStep(a: string, b: string): boolean {
  if (Math.abs(a.length - b.length) > 1 || a === b) return false;
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  const tail = (x: string, y: string) => x.slice(i + 1) === y.slice(i + (a.length === b.length ? 1 : 0));
  return a.length >= b.length ? tail(a, b) : a.slice(i) === b.slice(i + 1);
}

/** Every word the texts use, with how often (lowercased, a to z and digits, as the keyword search splits them). */
export function wordCounts(texts: Iterable<string>): Map<string, number> {
  const counts = new Map<string, number>();
  for (const t of texts) for (const w of t.toLowerCase().split(/[^a-z0-9]+/)) if (w) counts.set(w, (counts.get(w) ?? 0) + 1);
  return counts;
}

/**
 * Guesses for the message's words the history never uses. Candidates are words used at least twice (a word typed once
 * may be a typo itself); words under four letters and stopwords aren't guessed at.
 */
export function spellGuesses(message: string, counts: ReadonlyMap<string, number>): SpellGuess[] {
  const out: SpellGuess[] = [];
  const seen = new Set<string>();
  for (const typed of message.toLowerCase().split(/[^a-z0-9]+/)) {
    if (typed.length < 4 || /\d/.test(typed) || seen.has(typed) || counts.has(typed) || !contentWords(typed).length) continue;
    seen.add(typed);
    let best: { meant: string; rank: number; n: number } | undefined;
    const consider = (meant: string, rank: number) => {
      const n = counts.get(meant) ?? 0;
      if (n >= 2 && (!best || rank > best.rank || (rank === best.rank && n > best.n))) best = { meant, rank, n };
    };
    for (const s of squashes(typed)) if (s !== typed) consider(s, 4);
    const letters = sorted(typed);
    const [p, q] = codeOf(typed);
    for (const [w] of counts) {
      if (Math.abs(w.length - typed.length) > 3 || /\d/.test(w)) continue;
      if (w.length === typed.length && sorted(w) === letters) consider(w, 3);
      const [wp, wq] = codeOf(w);
      if (dice(typed, w) < MIN_DICE) continue;
      if (wp === p || wp === q || wq === p) consider(w, 2);
      else if (p.length >= 3 && w[0] === typed[0] && oneStep(wp, p)) consider(w, 1);
    }
    if (best) out.push({ typed, meant: best.meant });
  }
  return out;
}
