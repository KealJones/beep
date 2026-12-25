// Tangent mode: a short chain in the packet from this message to something old it strongly calls up, the way a friend
// explains a leap ("you said Batman, which rhymes with that Catman costume you told me about..."). The model already
// makes stretchy jumps on its own; what it can't do is reach into the user's history for one. Off unless a profile
// sets `tangent`, and one engine with a dial: TANGENT.tight for rare, pun-like jumps, TANGENT.loose for a chattier,
// more creative one.
//
// Two machines share one gate and one display:
// - Association (surface): a graph over the user's past turns, with edges for a shared rare word, a rhyme (a spelling
//   rhyme key, not real phonetics) and close meaning (the profile's static embedder). From the message, a small beam
//   spreads 1 to `hops` links out, every link strong on its own, and a path scores by its links' strengths times how far
//   its end sits from the message in meaning, so the plain "same topic" hit that search already brings never wins.
// - Analogy (shape): when the message reads like being stuck on something, a past turn that was stuck the same way in
//   an unrelated area, and whatever got it unstuck, is a jump search can't make. Shapes are read by meaning against a few
//   example sentences, as the sequence detector does: topic words cancel out between the centroids.
//
// The gate: the best chain must clear `floor`, the conversation must not read as serious (meaning against examples
// again, no word lists), and nothing in the last `cooldown` user turns of the session may have cleared the bar, so it
// can't fire turn after turn. The cooldown is worked out from the history, so every entry point gets it without saving
// any state.

import type { Session } from "./chat.ts";
import { cosine, type Embed } from "./embed.ts";
import { contentWords, estimateTokens, type Stemmer } from "./text.ts";

export interface TangentOptions {
  /** A chain comes in when its score (links' strengths multiplied, times its end's distance from the message) reaches this. */
  floor: number;
  /** Each link on its own must be at least this strong (0 to 1). */
  edge: number;
  /** Most links in a chain. */
  hops: number;
  /** Random spread on the ranking (0 = always the same pick). The gate always judges the unjittered score. */
  jitter: number;
  /** User turns of the current session before this message that must not have cleared the bar themselves. */
  cooldown: number;
  /** The conversation reads as serious when its seriousness (seriousScore) reaches this; then nothing fires. */
  serious: number;
  /** Also look for a stuck-the-same-way turn in another area, and what got it unstuck. */
  analogy: boolean;
  /** Ceiling on the section. */
  tokens: number;
}

// shortcut: both presets picked by eye on the synthetic stories in test/tangent.test.ts, not swept on real chats; tune
// them once Keal has used it on his own history.
export const TANGENT = {
  /** Puns and rare "wait, that reminds me" jumps: one strong link (a second one let chains wander off), long cooldown. */
  tight: { floor: 0.6, edge: 0.8, hops: 1, jitter: 0, cooldown: 5, serious: 0.05, analogy: true, tokens: 300 },
  /** Creative: weaker links, longer chains, a bit of randomness, short cooldown. */
  loose: { floor: 0.35, edge: 0.55, hops: 3, jitter: 0.15, cooldown: 1, serious: 0.1, analogy: true, tokens: 500 },
} satisfies Record<string, TangentOptions>;

export const TANGENT_HEAD =
  "A possible tangent: a strong, surprising link from this message to something older. Bring it up only if it fits the moment, the way a friend would (\"you said X, which made me think of Y\"); skip it otherwise:";

/** One link of a chain: how it got there and the turn it landed on. */
export interface TangentStep {
  /** "word", "rhyme", "meaning", or for an analogy "same shape" and then "what fixed it". */
  via: "word" | "rhyme" | "meaning" | "same shape" | "what fixed it";
  /** The words the link went through: the shared word, the two rhyming words. Empty for meaning and shape. */
  words: string[];
  sessionId: string;
  turn: number;
  /** The turn's ID as the packet shows it (packet.ts passageKey). */
  id: string;
  strength: number;
}

export interface Tangent {
  steps: TangentStep[];
  score: number;
}

// Example sentences, used only for their meaning. Each pair spans many topics so the topics cancel out.
export const STUCK_EXAMPLES = [
  "I keep trying the same thing over and over and it just isn't working.",
  "No matter how hard I push, it keeps failing.",
  "I've tried everything I can think of and I'm still stuck.",
  "Every time I try harder it gets worse.",
];
export const FIXED_EXAMPLES = [
  "It finally worked once I stopped forcing it and tried a different approach.",
  "When I backed off and changed tactics, it clicked.",
  "Turns out the trick was to do the opposite of what I was doing.",
  "I figured it out by coming at it from a totally different angle.",
];
export const PLAIN_EXAMPLES = ["What time does the store open tomorrow?", "Here is a photo of my dog at the park.", "Can you explain how this works?", "I had a sandwich for lunch."];
export const SERIOUS_EXAMPLES = [
  "My dad was just diagnosed with cancer and I don't know what to do.",
  "I think I'm going to get laid off and I'm scared about money.",
  "We need to fix this production outage right now, customers are down.",
  "My friend passed away last night.",
  "I'm really struggling with my mental health lately.",
  "The lawyer says we might lose the house.",
];
// Everyday asks as well as jokes, so the lean is about gravity, not about work versus play.
export const LIGHT_EXAMPLES = [
  "lol that's the dumbest thing I've ever heard, I love it",
  "ok random thought but what if cats had thumbs",
  "haha we watched a goofy movie last night",
  "can you help me write a function that sorts this list",
  "why does my css keep overflowing on mobile",
  "what should I make for dinner tonight",
];

/** A shape's lean: cosine to the centroid of `examples` minus cosine to the centroid of `against`. */
const lean = (embed: Embed, examples: readonly string[], against: readonly string[]) => {
  const a = centroid(embed, examples);
  const b = centroid(embed, against);
  return (text: string) => cosine(embed(text), a) - cosine(embed(text), b);
};

/** How serious a text reads: its lean toward SERIOUS_EXAMPLES over LIGHT_EXAMPLES. Over 0 leans serious. */
export const seriousScore = (embed: Embed) => lean(embed, SERIOUS_EXAMPLES, LIGHT_EXAMPLES);

/**
 * A spelling rhyme key: the word from its second-to-last vowel group on (from its last for one-syllable words), a final
 * silent-looking "e" dropped first. "batman" and "catman" share "atman". Undefined for words too short to rhyme on.
 */
// shortcut: spelling, not sound ("though"/"tough" match, "blue"/"through" don't); swap in a phonetic dictionary if the misses matter.
export function rhymeKey(word: string): string | undefined {
  const w = word.toLowerCase().replace(/[^a-z]/g, "").replace(/([^aeiouy])e$/, "$1");
  if (w.length < 4) return undefined;
  const groups = [...w.matchAll(/[aeiouy]+/g)];
  const from = groups.at(groups.length >= 2 ? -2 : -1)?.index;
  if (from === undefined || from === 0) return undefined;
  const key = w.slice(from);
  return key.length >= 3 ? key : undefined;
}

interface Node {
  sessionId: string;
  turn: number;
  text: string;
  words: Map<string, string>; // stem -> surface word
  rhymes: Map<string, string>; // rhyme key -> surface word
  vec: Float32Array;
}

/** Surface words worth linking on: letters in them, four or more characters. */
const linkWords = (text: string, stemmer: Stemmer) => {
  const out = new Map<string, string>();
  for (const raw of text.toLowerCase().split(/[^a-z0-9']+/)) {
    const w = raw.replace(/'/g, "");
    if (w.length < 4 || !/[a-z]/.test(w)) continue;
    const stem = contentWords(w, stemmer)[0];
    if (stem && !out.has(stem)) out.set(stem, w);
  }
  return out;
};

const rhymesOf = (words: Map<string, string>) => {
  const out = new Map<string, string>();
  for (const w of words.values()) {
    const k = rhymeKey(w);
    if (k && !out.has(k)) out.set(k, w);
  }
  return out;
};

export interface TangentInput {
  history: Session[];
  message: string;
  embed: Embed;
  options: TangentOptions;
  /** The session the message continues: left out of the graph (a link to five minutes ago is no leap), read for the gate. */
  currentId?: string;
  stemmer?: Stemmer;
  /** The ID a turn shows in the packet. */
  idOf: (sessionId: string, turn: number) => string;
}

/** The chain this message calls up, or undefined when the gate stays shut. */
export function findTangent({ history, message, embed, options, currentId, stemmer = "suffix", idOf }: TangentInput): Tangent | undefined {
  const current = history.find((s) => s.id === currentId);
  const earlier = (current?.turns ?? []).filter((t) => t.role === "user").map((t) => t.content);
  // A front end that logs the message before building its packet shouldn't count it as an earlier turn.
  if (earlier.at(-1) === message) earlier.pop();
  // Not in a serious conversation: the message and the two user turns before it, on average.
  const serious = seriousScore(embed);
  const mood = [message, ...earlier.slice(-2)].map(serious);
  if (mood.reduce((a, b) => a + b, 0) / mood.length >= options.serious) return undefined;

  const search = searcher(history, embed, options, currentId, stemmer, idOf);
  const best = search(message, options.jitter);
  if (!best || best.score < options.floor) return undefined;
  for (const before of earlier.slice(Math.max(0, earlier.length - options.cooldown))) if ((search(before, 0)?.score ?? 0) >= options.floor) return undefined;
  return best;
}

/** The section's lines: one per link, each with the turn ID it landed on and a short snippet. */
export function tangentLines(history: Session[], tangent: Tangent, tokens: number): string[] {
  const lines: string[] = [];
  let spent = 0;
  for (const [i, s] of tangent.steps.entries()) {
    const session = history.find((x) => x.id === s.sessionId);
    const words = session?.turns[s.turn]?.content.split(/\s+/).filter(Boolean) ?? [];
    const snippet = words.slice(0, SNIPPET_WORDS).join(" ") + (words.length > SNIPPET_WORDS ? "…" : "");
    const from = i === 0 ? "This message" : "That";
    const how =
      s.via === "word" ? `${from} shares "${s.words[0]}" with` :
      s.via === "rhyme" ? `${from} says "${s.words[0]}", which rhymes with "${s.words[1]}" in` :
      s.via === "meaning" ? `${from} reads close to` :
      s.via === "same shape" ? `${from} reads like being stuck the same way as, in another area,` :
      "What got that unstuck:";
    const line = `- ${how} [${s.id}]${session?.date ? ` ${session.date}` : ""}: "${snippet}"`;
    spent += estimateTokens(`\n${line}`);
    if (spent > tokens) break;
    lines.push(line);
  }
  return lines;
}

// shortcut: fixed sizes picked by eye; make them options if a reader run shows the snippet length matters.
const SNIPPET_WORDS = 20;
const BEAM = 12;
const RARITY_TURNS = 200;
// A shape score this high counts as fully that shape (potion-base-8M: clear examples land at 0.3 to 0.45).
const SHAPE_FULL = 0.3;
// The fix may come a few turns after the stuck one, in the same session.
const FIX_TURNS = 3;

function searcher(history: Session[], embed: Embed, options: TangentOptions, currentId: string | undefined, stemmer: Stemmer, idOf: TangentInput["idOf"]) {
  const nodes: Node[] = [];
  for (const s of history) {
    if (s.id === currentId) continue;
    s.turns.forEach((t, turn) => {
      if (t.role !== "user") return;
      const words = linkWords(t.content, stemmer);
      nodes.push({ sessionId: s.id, turn, text: t.content, words, rhymes: rhymesOf(words), vec: embed(t.content) });
    });
  }
  if (nodes.length < 2) return () => undefined;
  // Rarity, 0 to 1, counted over every turn of the history, the assistant's included: its longer replies use everyday
  // words ("make", "keep") a lot, so a short history still learns they're common. A word in one turn only is 1.
  const all = history.flatMap((s) => s.turns.map((t) => linkWords(t.content, stemmer)));
  const count = (pick: (w: Map<string, string>) => Iterable<string>) => {
    const c = new Map<string, number>();
    for (const w of all) for (const k of new Set(pick(w))) c.set(k, (c.get(k) ?? 0) + 1);
    // Scaled against at least RARITY_TURNS turns: in a short history every word looks rare, so links by word or rhyme
    // only reach full strength once there's enough chat to tell.
    return (k: string) => Math.log(all.length / (c.get(k) ?? all.length)) / Math.log(Math.max(all.length, RARITY_TURNS));
  };
  const wordRare = count((w) => w.keys());
  const rhymeRare = count((w) => rhymesOf(w).keys());

  // The strongest single link from a text to a node, by any machine.
  type Link = Pick<TangentStep, "via" | "words" | "strength">;
  const link = (words: Map<string, string>, rhymes: Map<string, string>, vec: Float32Array, to: Node): Link | undefined => {
    let best: Link | undefined;
    const offer = (l: Link) => {
      if (l.strength >= options.edge && (!best || l.strength > best.strength)) best = l;
    };
    for (const [stem, w] of words) if (to.words.has(stem)) offer({ via: "word", words: [w], strength: wordRare(stem) });
    for (const [k, w] of rhymes) {
      const other = to.rhymes.get(k)!;
      // A rhyme between two different words; the same word is a word link.
      if (other && contentWords(other, stemmer)[0] !== contentWords(w, stemmer)[0]) offer({ via: "rhyme", words: [w, other], strength: rhymeRare(k) });
    }
    offer({ via: "meaning", words: [], strength: Math.max(0, cosine(vec, to.vec)) });
    return best;
  };

  const stuck = options.analogy ? lean(embed, STUCK_EXAMPLES, PLAIN_EXAMPLES) : undefined;
  const fixed = options.analogy ? lean(embed, FIXED_EXAMPLES, PLAIN_EXAMPLES) : undefined;
  const step = (n: Node, l: Link): TangentStep => ({ ...l, sessionId: n.sessionId, turn: n.turn, id: idOf(n.sessionId, n.turn) });

  return (message: string, jitter: number): Tangent | undefined => {
    const q = embed(message);
    const surprise = (n: Node) => 1 - Math.max(0, cosine(q, n.vec));
    const random = seeded(message);
    const rank = (score: number) => score * (1 + jitter * (random() * 2 - 1));
    const qWords = linkWords(message, stemmer);
    let beam: { path: Node[]; steps: TangentStep[]; strength: number }[] = [{ path: [], steps: [], strength: 1 }];
    const found: (Tangent & { rank: number })[] = [];

    // Spreading activation: each round extends the strongest paths by one strong link to a node not on them.
    for (let hop = 0; hop < options.hops && beam.length; hop++) {
      const next: typeof beam = [];
      for (const b of beam) {
        const at = b.path.at(-1);
        const [words, rhymes, vec] = at ? [at.words, at.rhymes, at.vec] : [qWords, rhymesOf(qWords), q];
        for (const n of nodes) {
          if (b.path.includes(n)) continue;
          const l = link(words, rhymes, vec, n);
          if (!l) continue;
          const strength = b.strength * l.strength;
          const path = { path: [...b.path, n], steps: [...b.steps, step(n, l)], strength };
          next.push(path);
          const score = strength * surprise(n);
          found.push({ steps: path.steps, score, rank: rank(score) });
        }
      }
      beam = next.sort((a, b) => rank(b.strength) - rank(a.strength)).slice(0, BEAM);
    }

    // Analogy: the message reads stuck, a past turn reads stuck the same way about something far off, and a turn at or
    // shortly after it reads like the fix.
    const shape = stuck?.(message) ?? 0;
    if (stuck && fixed && shape > 0) {
      for (const n of nodes) {
        const s = stuck(n.text);
        if (s <= 0) continue;
        const session = history.find((x) => x.id === n.sessionId)!;
        let fix: { turn: number; score: number } | undefined;
        for (let t = n.turn; t < Math.min(session.turns.length, n.turn + 2 * FIX_TURNS); t++) {
          const turn = session.turns[t]!;
          if (turn.role !== "user") continue;
          const f = fixed(turn.content);
          if (!fix || f > fix.score) fix = { turn: t, score: f };
        }
        if (!fix || fix.score <= 0) continue;
        const strength = Math.min(1, Math.min(shape, s, fix.score) / SHAPE_FULL);
        if (strength < options.edge) continue;
        const steps: TangentStep[] = [step(n, { via: "same shape", words: [], strength })];
        if (fix.turn !== n.turn) steps.push({ via: "what fixed it", words: [], strength: Math.min(1, fix.score / SHAPE_FULL), sessionId: n.sessionId, turn: fix.turn, id: idOf(n.sessionId, fix.turn) });
        const score = strength * surprise(n);
        found.push({ steps, score, rank: rank(score) });
      }
    }

    const pick = found.sort((a, b) => b.rank - a.rank)[0];
    return pick && { steps: pick.steps, score: pick.score };
  };
}

function centroid(embed: Embed, texts: readonly string[]): Float32Array {
  const out = new Float32Array(embed(texts[0]!).length);
  for (const t of texts) embed(t).forEach((v, i) => (out[i] += v));
  const norm = Math.hypot(...out) || 1;
  return out.map((v) => v / norm);
}

/** A small PRNG seeded from the text, so the same message on the same history always picks the same tangent. */
function seeded(text: string): () => number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193) >>> 0;
  return () => {
    h = (h + 0x6d2b79f5) >>> 0;
    let t = Math.imul(h ^ (h >>> 15), 1 | h);
    t ^= t + Math.imul(t ^ (t >>> 7), 61 | t);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
