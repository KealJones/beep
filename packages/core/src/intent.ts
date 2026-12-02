// What a user sentence is doing, read by meaning instead of by grammar: a standing rule, an ask to remember, a
// correction, something ongoing (a project, plan or goal), a dated event, a preference, a lasting fact about the user,
// or none of those. The profile's static embedder (embed.ts) turns the sentence into a vector; a softmax layer trained
// on labeled sentences (evals/intent/, weights in intent-weights.ts) reads it, with cheap cues the vector is blind to:
// who the sentence is about, whether it asks, whether it negates, and how long it is. Same code and weights in the app and the evals.

import type { Embed } from "./embed.ts";
import { INTENT_WEIGHTS } from "./intent-weights.ts";

export const INTENTS = ["remember", "rule", "update", "ongoing", "event", "preference", "fact", "other"] as const;
export type Intent = (typeof INTENTS)[number];

export interface IntentModel {
  /** Which embedder the weights were trained on: another model's vectors would mean nothing to them. */
  embedModel: string;
  labels: readonly Intent[];
  /** One row per label: the embedding dimensions, then the cues. */
  w: number[][];
  b: number[];
}

export interface IntentRead {
  label: Intent;
  /** The probability of that label. */
  p: number;
  probs: Record<Intent, number>;
}

// The vector averages words, so it can't see who a sentence is about, whether it asks, or a "not".
const FIRST = /\b(?:i|i'm|im|i've|ive|i'd|i'll|me|my|mine|myself|we|we're|we've|our|ours|us|yo|mi|mis|me|nosotros|nuestro|nuestra)\b/i;
const SECOND = /\b(?:you|your|you're|youre|yours|u|ur|tu|tus|usted)\b/i;
const ASKS = /\?\s*$|^\s*(?:who|what|when|where|why|how|which|is|are|do|does|did|can|could|would|should|will|qu[eé]|c[oó]mo|cu[aá]ndo|d[oó]nde)\b/i;
const NEGATES = /\b(?:not|never|no|n't|don't|dont|doesn't|didn't|won't|stop|quit|anymore|no longer|nunca|ya no)\b|n't\b/i;

/** The cues after the embedding: first person, second person, a question, a negation, length (log words, scaled). */
export function cues(text: string): number[] {
  const words = text.trim().split(/\s+/).filter(Boolean).length;
  return [+FIRST.test(text), +SECOND.test(text), +ASKS.test(text), +NEGATES.test(text), Math.log1p(words) / 4];
}

export function features(text: string, embed: Embed): number[] {
  return [...embed(text), ...cues(text)];
}

export function softmax(z: number[]): number[] {
  const m = Math.max(...z);
  const e = z.map((v) => Math.exp(v - m));
  const s = e.reduce((a, v) => a + v, 0);
  return e.map((v) => v / s);
}

export function readWith(model: IntentModel, x: number[]): IntentRead {
  const probs = softmax(model.w.map((row, i) => row.reduce((a, wj, j) => a + wj * x[j]!, model.b[i]!)));
  let best = 0;
  for (let i = 1; i < probs.length; i++) if (probs[i]! > probs[best]!) best = i;
  return { label: model.labels[best]!, p: probs[best]!, probs: Object.fromEntries(model.labels.map((l, i) => [l, probs[i]!])) as Record<Intent, number> };
}

/** What a sentence is doing, or undefined when there's no embedder for the shipped weights. */
export function readIntent(text: string, embed: Embed | undefined, model: IntentModel = INTENT_WEIGHTS): IntentRead | undefined {
  if (!embed || !model.w.length) return undefined;
  const x = features(text, embed);
  // Weights for another embedder's vectors would read garbage: a width that doesn't fit means no read.
  return x.length === model.w[0]!.length ? readWith(model, x) : undefined;
}

/** Sentences of a message, the way the classifier was trained: one per line or terminal punctuation. */
export const sentencesFor = (text: string) =>
  text
    .split(/(?<=[.!?])\s+|\n+/)
    .map((s) => s.trim())
    .filter((s) => /[\p{L}]/u.test(s));
