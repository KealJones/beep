// Text helpers shared by search, the resolver and token budgeting.

import { stemmer as porter } from "stemmer";

const STOPWORDS = new Set(
  `a an the and or but if then so of to in on at by for with from up down out over under about into onto
  is are was were be been being am do does did doing have has had having can could should would will shall may might must
  i me my mine myself you your yours yourself we us our ours he him his she her hers it its they them their theirs
  this that these those there here what which who whom whose when where why how all any both each few more most other some such
  no nor not only own same than too very just also as s t don didn doesn isn wasn aren weren won wouldn couldn shouldn
  ok okay yes yeah yep thanks thank please hey hi hello sure cool great got let lets like really well much many`
    .split(/\s+/)
    .filter(Boolean),
);

// Crude suffix stripping. It misses some pairs ("wedding" -> "wedd" but "weddings" -> "wedding"), yet on the claude profile
// it beat Porter and an inflection-only Porter2 at every gate bar on the dev slice: fuller conflation let in more wrong units (P17).
function suffix(word: string): string {
  if (word.length > 5 && word.endsWith("ies")) return word.slice(0, -3) + "y";
  if (word.length > 5 && word.endsWith("ing")) return word.slice(0, -3);
  if (word.length > 4 && word.endsWith("ed")) return word.slice(0, -2);
  if (word.length > 3 && word.endsWith("s") && !word.endsWith("ss")) return word.slice(0, -1);
  return word;
}

/** How content words are stemmed: "suffix" strips a few endings, "porter" is the Porter (1980) stemmer. Set per profile. */
export type Stemmer = "suffix" | "porter";
const STEM: Record<Stemmer, (word: string) => string> = { suffix, porter };

// Scripts written without spaces between words: Chinese, Japanese, Thai, Lao, Khmer, Burmese.
const UNSPACED = /[\p{scx=Han}\p{scx=Hira}\p{scx=Kana}\p{sc=Thai}\p{sc=Lao}\p{sc=Khmr}\p{sc=Mymr}]/u;
let segmenter: Intl.Segmenter | undefined;

/**
 * A text's lowercased words, in any script: the one splitter search, notes and offers share. Accents are dropped
 * ("München" and "Munchen" are one word). Unspaced scripts are cut by the platform's dictionary (Intl.Segmenter), not
 * into character pairs, since a one-character word like 猫 (cat) would then never match itself between other neighbours.
 */
export function wordsOf(text: string): string[] {
  // Nearly all text, and several times faster on it: this runs over the whole history on every message. Curly quotes,
  // dashes and the like only separate words, so text with those (every message typed on an iPhone) goes this way too.
  if (!/[^\x00-\x7f\u00a0-\u00a9\u00ab-\u00b4\u00b6-\u00b9\u00bb-\u00bf\u2000-\u206f]/.test(text)) return text.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  const plain = text.normalize("NFD").replace(/[\u0300-\u036f]/g, "").normalize("NFC").toLowerCase();
  const words = plain.split(/[^\p{L}\p{M}\p{Nd}]+/u).filter(Boolean);
  if (!UNSPACED.test(plain)) return words;
  const { segment } = (segmenter ??= new Intl.Segmenter(undefined, { granularity: "word" }));
  return words.flatMap((w) => (UNSPACED.test(w) ? [...segment.call(segmenter, w)].map((s) => s.segment) : w));
}

/** Lowercased, stemmed content words. Numbers are kept, since "4096" is often the thing being asked about. */
export function contentWords(text: string, stemmer: Stemmer = "suffix"): string[] {
  const out: string[] = [];
  for (const raw of wordsOf(text)) {
    if (STOPWORDS.has(raw)) continue;
    out.push(STEM[stemmer](raw));
  }
  return out;
}

// Letters of other scripts take more tokens: about one each in Chinese, Japanese, Korean and the unspaced scripts, about
// two characters a token in the rest (Greek, Cyrillic, Hebrew, Arabic, Indic...). Curly quotes, dashes and emoji aren't in here.
const DENSE = /[\u0e00-\u0eff\u1000-\u109f\u1100-\u11ff\u1780-\u17ff\u2e80-\ud7ff\uf900-\ufaff\uff00-\uffef]/g;
const HALF_DENSE = /[\u0370-\u0dff\u0f00-\u0fff\u10a0-\u10ff\u1200-\u177f\u1800-\u1dff\u1f00-\u1fff]/g;
const count = (text: string, re: RegExp) => text.match(re)?.length ?? 0;

// shortcut: ~3.5 characters per token over-counts slightly for English, which is the safe side for budgets and cost.
// Swap for the provider's token counter once a key is wired in.
export function estimateTokens(text: string): number {
  const dense = count(text, DENSE);
  const half = count(text, HALF_DENSE);
  return Math.ceil((text.length - dense - half) / 3.5 + dense + half / 2);
}

/** The start of a text that fits in `tokens`, never ending inside an emoji. */
export function clipTokens(text: string, tokens: number): string {
  if (tokens <= 0) return "";
  let cut = text.slice(0, Math.max(0, Math.floor(tokens * 3.5)));
  for (let n = estimateTokens(cut); n > tokens; n = estimateTokens(cut)) cut = cut.slice(0, Math.floor((cut.length * tokens) / n));
  return cut.replace(/[\ud800-\udbff]$/, "");
}

/** Text with any half of a cut-in-two emoji replaced (String.toWellFormed, which TypeScript's ES2023 library lacks): an API can refuse a request holding one. */
export const wellFormed = (text: string) => text.replace(/\p{Surrogate}/gu, "\ufffd");
