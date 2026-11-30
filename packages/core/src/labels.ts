// Topics, named by the reply model and matched with the static embedder (embed.ts). Each reply ends with a hidden
// <topics> line naming what the user's message was about (TOPICS_NOTE). splitTopics takes it off before the reply is
// shown or saved, and the names go on the user turn. labelTopics groups turns by those names, merging names the
// embedder reads as the same thing ("tilde" and "tilde engine"). It also files turns without names (older history,
// side threads) under the named topic closest to them, read together with the reply they answer. It never makes a
// topic up: Potion alone sorted real chats into mush (evals/results/topic-sort.md).

import type { Session, TurnRef } from "./chat.ts";
import { cosine, type Embed } from "./embed.ts";
import { contentWords } from "./text.ts";

/** Added to the system prompt; the packet's topic list (topicNote) gives the names to reuse. */
export const TOPICS_NOTE =
  "End every reply with one last line, <topics>name; name</topics>, naming what the user's message was about in one to three short lowercase names of two to four words. Reuse a name from the packet's topic list whenever one fits, and only make a new one for something new. The user never sees this line.";

/** Takes the <topics> line off a reply: what's left is the reply to show and save, plus the names. */
export function splitTopics(reply: string): { reply: string; topics?: string[] } {
  const m = reply.match(/\s*<topics>([\s\S]*?)<\/topics>\s*$/);
  if (!m) return { reply };
  const topics = [...new Set(m[1]!.split(/[;,\n]/).map((t) => t.trim().toLowerCase()).filter((t) => t && t.length <= 60))].slice(0, 3);
  const rest = reply.slice(0, m.index).trimEnd();
  return topics.length ? { reply: rest, topics } : { reply: rest };
}

/** The packet's list of names already in use, most recent first, so the model reuses them. "" when there are none. */
export function topicNote(history: Session[], limit = 40): string {
  const names: string[] = [];
  for (let s = history.length - 1; s >= 0 && names.length < limit; s--)
    for (let i = history[s]!.turns.length - 1; i >= 0 && names.length < limit; i--)
      for (const t of history[s]!.turns[i]!.topics ?? []) if (!names.includes(t)) names.push(t);
  return names.length ? `Topics so far: ${names.join("; ")}` : "";
}

export interface Topic {
  id: number;
  /** The name the model used most for it. */
  name: string;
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
  /** Two names are one topic at or above this cosine ("tilde" and "tilde engine" are 0.87). */
  same?: number;
  /** A turn without names joins the closest topic at or above this cosine, else stays unlabeled. */
  route?: number;
  /** How much of the assistant turn just before is mixed into an unnamed turn's vector. */
  reply?: number;
  /** Turns with fewer content words than this keep the labels of the user turn before them in that session. */
  minWords?: number;
  /** An unnamed turn keeps the labels of the user turn before it unless another topic beats them by this cosine. 0 is off. */
  stay?: number;
}

const DEFAULTS: Required<LabelOptions> = { same: 0.85, route: 0.5, reply: 3, minWords: 3, stay: 0 };

export function labelTopics(history: Session[], embed: Embed, options: LabelOptions = {}): Labels {
  const o = { ...DEFAULTS, ...options };
  const names: Map<string, number>[] = []; // per topic: each name used and how often
  const nameVecs: { id: number; v: Float32Array }[] = [];
  const sums: Float32Array[] = [];
  const of = new Map<string, number[]>();
  const turnVec = (s: Session, i: number) => {
    const before = s.turns[i - 1];
    const v = embed(s.turns[i]!.content);
    return before?.role === "assistant" && o.reply ? mix(v, embed(before.content), o.reply) : v;
  };
  const topicOf = (name: string) => {
    for (let t = 0; t < names.length; t++) if (names[t]!.has(name)) return t;
    const v = embed(name);
    const near = nameVecs.find((n) => cosine(v, n.v) >= o.same);
    const t = near ? near.id : names.push(new Map()) - 1;
    nameVecs.push({ id: t, v });
    names[t]!.set(name, 0);
    return t;
  };

  // Named turns first, over the whole history, so older unnamed turns can join topics named later.
  for (const s of history)
    s.turns.forEach((turn, i) => {
      if (turn.role !== "user" || !turn.topics?.length) return;
      const ids = [...new Set(turn.topics.map((name) => {
        const t = topicOf(name);
        names[t]!.set(name, names[t]!.get(name)! + 1);
        return t;
      }))];
      const v = turnVec(s, i);
      for (const t of ids) {
        sums[t] ??= new Float32Array(v.length);
        for (let j = 0; j < v.length; j++) sums[t]![j]! += v[j]!;
      }
      of.set(`${s.id}#${i}`, ids);
    });

  // Then the rest, in order, so a short "go" keeps whatever the turn before it got. core's cosine is a plain dot
  // product for unit vectors; a topic's sum isn't one, so it's divided by its length.
  const lengths = sums.map((sum) => Math.hypot(...sum) || 1);
  for (const s of history) {
    let prev: number[] = [];
    s.turns.forEach((turn, i) => {
      if (turn.role !== "user") return;
      const key = `${s.id}#${i}`;
      let ids = of.get(key);
      if (!ids && contentWords(turn.content).length < o.minWords) ids = prev.length ? prev : undefined;
      else if (!ids && sums.length) {
        const v = turnVec(s, i);
        const sim = (t: number) => cosine(v, sums[t]!) / lengths[t]!;
        let best = -1, score = -Infinity;
        sums.forEach((_, t) => {
          const c = sim(t);
          if (c > score) (best = t), (score = c);
        });
        // Conversations mostly stay on topic, so the topic before wins unless another clearly beats it.
        if (o.stay && prev.length && score - Math.max(...prev.map(sim)) < o.stay) ids = prev;
        else if (score >= o.route) ids = [best];
      }
      if (ids) of.set(key, ids);
      prev = ids ?? [];
    });
  }

  const turns = names.map(() => [] as TurnRef[]);
  const last = names.map(() => -1);
  let clock = 0;
  for (const s of history)
    s.turns.forEach((_, i) => {
      clock++;
      for (const t of of.get(`${s.id}#${i}`) ?? []) turns[t]!.push({ sessionId: s.id, turn: i }), (last[t] = clock);
    });
  return {
    topics: names
      .map((n, id) => ({ id, name: [...n].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]![0], turns: turns[id]! }))
      .sort((a, b) => last[b.id]! - last[a.id]!),
    of,
  };
}

/** a + w·b, normalized. */
function mix(a: Float32Array, b: Float32Array, w: number): Float32Array {
  const out = a.map((x, j) => x + w * b[j]!);
  const n = Math.hypot(...out);
  return n ? out.map((x) => x / n) : out;
}
