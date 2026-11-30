// Sorts the user's turns into topics with the static embedder (embed.ts): no model call, deterministic, so the same
// history always gives the same topics. Each user turn joins the topic it's closest to, or starts a new one; a turn
// whose other sentences lean somewhere else also gets those topics' labels, so one message can carry several. A turn
// too short to judge ("go", "yeah do that") keeps the labels of the user turn before it in that session. Each turn is
// read together with the assistant reply it answers, since casual turns ("merge 19, it's not loading") barely name
// their topic. Thresholds were set on hand-labeled real chats (evals/loop/topic-sort.ts, evals/results/topic-sort.md).

import type { Session, TurnRef } from "./chat.ts";
import { type Embed } from "./embed.ts";
import { contentWords } from "./text.ts";

export interface Topic {
  id: number;
  /** The words that set this topic apart from the others, best first. */
  words: string[];
  /** Every user turn labeled with it, oldest first. */
  turns: TurnRef[];
}

export interface Labels {
  /** Most recently active first. */
  topics: Topic[];
  /** Topic ids per user turn, keyed `${sessionId}#${turn}`; the first is the turn's main topic. */
  of: Map<string, number[]>;
}

export interface LabelOptions {
  /** A turn joins its closest topic at or above this cosine, else starts a new topic. */
  join?: number;
  /** Added to the previous turn's topics, since a conversation tends to stay on topic. */
  stay?: number;
  /** A sentence adds another topic's label at or above this cosine, if it's closer to that topic than to the turn's own. */
  side?: number;
  /** Turns and sentences with fewer content words than this aren't judged. */
  minWords?: number;
  /**
   * How much of the assistant turn just before is mixed into a turn's vector. Short replies like "merge 19, it's not
   * loading" only name their topic through what they answer. 0: the turn alone.
   */
  reply?: number;
  /**
   * Subtract the history's mean turn vector before comparing. Static embeddings share a common direction whose size
   * depends on the writing (long formal turns sit closer together than short casual ones), so without this one cosine
   * cutoff can't fit both.
   */
  center?: boolean;
}

const DEFAULTS: Required<LabelOptions> = { join: 0.5, stay: 0.4, side: 0.7, minWords: 3, reply: 3, center: false };

const sentencesOf = (text: string) => text.split(/(?<=[.!?])\s+|\n+/).filter((s) => s.trim());

export function labelTopics(history: Session[], raw: Embed, options: LabelOptions = {}): Labels {
  const o = { ...DEFAULTS, ...options };
  const embed = o.center ? centered(history, raw, o.minWords) : raw;
  const sums: Float32Array[] = [];
  const turns: TurnRef[][] = [];
  const last: number[] = [];
  const of = new Map<string, number[]>();
  let clock = 0;

  // Cosine to a topic's centroid: the sum of its normalized turn vectors, so its own norm divides out.
  const sim = (v: Float32Array, t: number) => {
    const s = sums[t]!;
    let dot = 0, norm = 0;
    for (let j = 0; j < v.length; j++) (dot += v[j]! * s[j]!), (norm += s[j]! * s[j]!);
    return norm ? dot / Math.sqrt(norm) : 0;
  };
  const closest = (v: Float32Array, bonus: number[] = []) => {
    let best = -1, score = -Infinity;
    for (let t = 0; t < sums.length; t++) {
      const c = sim(v, t) + (bonus.includes(t) ? o.stay : 0);
      if (c > score) (best = t), (score = c);
    }
    return { best, score };
  };
  const add = (t: number, v: Float32Array, ref: TurnRef) => {
    const s = sums[t]!;
    for (let j = 0; j < v.length; j++) s[j]! += v[j]!;
    if (turns[t]!.at(-1) !== ref) turns[t]!.push(ref);
    last[t] = clock;
  };

  for (const session of history) {
    let prev: number[] = [];
    session.turns.forEach((turn, i) => {
      if (turn.role !== "user") return;
      clock++;
      const ref = { sessionId: session.id, turn: i };
      if (contentWords(turn.content).length < o.minWords) {
        if (!prev.length) return;
        for (const t of prev) turns[t]!.push(ref), (last[t] = clock);
        of.set(`${session.id}#${i}`, prev);
        return;
      }
      const before = session.turns[i - 1];
      const v = before?.role === "assistant" && o.reply ? mix(embed(turn.content), embed(before.content), o.reply) : embed(turn.content);
      let { best, score } = closest(v, prev);
      if (score < o.join) {
        best = sums.length;
        sums.push(new Float32Array(v.length));
        turns.push([]);
      }
      add(best, v, ref);
      const labels = [best];
      const sentences = sentencesOf(turn.content).filter((s) => contentWords(s).length >= o.minWords);
      if (sentences.length > 1)
        for (const s of sentences) {
          const sv = embed(s);
          const other = closest(sv);
          if (other.best !== best && other.score >= o.side && other.score > sim(sv, best) && !labels.includes(other.best)) {
            labels.push(other.best);
            add(other.best, sv, ref);
          }
        }
      of.set(`${session.id}#${i}`, labels);
      prev = labels;
    });
  }

  return { topics: name(history, of, turns).sort((a, b) => last[b.id]! - last[a.id]!), of };
}

/** The embedder minus the mean vector of the history's judged user turns, renormalized. */
function centered(history: Session[], embed: Embed, minWords: number): Embed {
  let mean: Float32Array | undefined;
  let n = 0;
  for (const s of history)
    for (const t of s.turns)
      if (t.role === "user" && contentWords(t.content).length >= minWords) {
        const v = embed(t.content);
        mean ??= new Float32Array(v.length);
        for (let j = 0; j < v.length; j++) mean[j]! += v[j]!;
        n++;
      }
  if (!mean) return embed;
  for (let j = 0; j < mean.length; j++) mean[j]! /= n;
  return (text) => mix(embed(text), mean, -1);
}

/** a + w·b, normalized. */
function mix(a: Float32Array, b: Float32Array, w: number): Float32Array {
  const out = a.map((x, j) => x + w * b[j]!);
  const n = Math.hypot(...out);
  return n ? out.map((x) => x / n) : out;
}

// Names each topic by its words weighted by how few other topics use them (tf-idf over topics), shown in their most
// common spelling.
function name(history: Session[], of: Map<string, number[]>, turns: TurnRef[][]): Topic[] {
  const text = new Map<string, string>(history.flatMap((s) => s.turns.map((t, i) => [`${s.id}#${i}`, t.content])));
  const counts = turns.map(() => new Map<string, number>());
  const forms = new Map<string, Map<string, number>>();
  for (const [key, ids] of of)
    for (const raw of text.get(key)!.toLowerCase().match(/[a-z][a-z0-9]{2,}/g) ?? []) {
      const stem = contentWords(raw)[0];
      if (!stem) continue;
      for (const t of ids) counts[t]!.set(stem, (counts[t]!.get(stem) ?? 0) + 1);
      const f = forms.get(stem) ?? new Map<string, number>();
      f.set(raw, (f.get(raw) ?? 0) + 1);
      forms.set(stem, f);
    }
  const df = new Map<string, number>();
  for (const c of counts) for (const stem of c.keys()) df.set(stem, (df.get(stem) ?? 0) + 1);
  return turns.map((refs, id) => ({
    id,
    turns: refs,
    words: [...counts[id]!]
      .map(([stem, n]) => ({ stem, score: n * Math.log((1 + counts.length) / df.get(stem)!) }))
      .sort((a, b) => b.score - a.score || a.stem.localeCompare(b.stem))
      .slice(0, 3)
      .map(({ stem }) => [...forms.get(stem)!].sort((a, b) => b[1] - a[1])[0]![0]),
  }));
}
