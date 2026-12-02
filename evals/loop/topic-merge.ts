// How many threads core's topicTree leaves at each merge cosine, on the reply model's real `area / thread` names, and
// how many merged threads mix source chats (wrong merges), next to candidate rules not in core (name words, turn order,
// turn content). Reads a folder from the Haiku topic-naming run: stream.json
// (the turns, each with its source `chat` and project `group`) and nested-*.jsonl ({"i": turn, "topics": [...]}).
// Prints counts only: the folder holds private chat text and stays out of git.
//
//   node --experimental-strip-types evals/loop/topic-merge.ts /path/to/topictest [--model potion-base-8M] [--same 2,0.85,0.8,0.75,0.7]
//
// --same 2 (or anything at 1 or above) is exact names only. SHOW=1 prints each merge to stderr, names and all: private.

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { contentWords, cosine, topicTree, type Session } from "@beep/core";
import { loadEmbedder } from "../src/embedder.ts";

const { values, positionals } = parseArgs({ allowPositionals: true, options: { model: { type: "string", default: "potion-base-8M" }, same: { type: "string", default: "2,0.85,0.8,0.75,0.7" } } });
const dir = positionals[0];
if (!dir) throw new Error("usage: topic-merge.ts <folder with stream.json and nested-*.jsonl>");
const stream: { i: number; chat: string; group: string; msg: string; reply: string }[] = JSON.parse(readFileSync(join(dir, "stream.json"), "utf8"));
const labels = new Map<number, string[]>();
for (const f of readdirSync(dir).filter((f) => /^nested-\d+\.jsonl$/.test(f)))
  for (const line of readFileSync(join(dir, f), "utf8").split("\n").filter((l) => l.trim())) {
    const r = JSON.parse(line);
    labels.set(r.i, r.topics);
  }
// One session in stream order, each user turn followed by (the start of) its reply.
const history: Session[] = [{ id: "2026/11/30", turns: stream.flatMap((x) => [{ role: "user" as const, content: x.msg, topics: labels.get(x.i) ?? [] }, { role: "assistant" as const, content: x.reply }]) }];
const embed = loadEmbedder(values.model!);
const chatOf = (r: { turn: number }) => stream[r.turn / 2]!.chat;
/** Of all pairs of turns sharing a thread, the share from the same chat: 1 means no thread mixes chats. */
function purity(groups: { turn: number }[][]): string {
  let same = 0, all = 0;
  for (const g of groups)
    for (let i = 0; i < g.length; i++) for (let j = 0; j < i; j++) (all++, chatOf(g[i]!) === chatOf(g[j]!) && same++);
  return `${((100 * same) / Math.max(1, all)).toFixed(1)}% of ${all}`;
}

console.log(`${labels.size} labeled turns from ${new Set(stream.map((x) => x.chat)).size} chats in ${new Set(stream.map((x) => x.group)).size} projects, ${values.model}\n`);
console.log("| merge | areas | threads | merged threads | merged threads mixing chats | same-thread turn pairs from one chat |");
console.log("|---|---|---|---|---|---|");
for (const same of values.same!.split(",").map(Number)) {
  const tree = topicTree(history, { embed, same });
  const sources = (refs: { turn: number }[]) => new Set(refs.map(chatOf));
  const threads = tree.areas.flatMap((a) => a.threads);
  // Merged: several names in one thread. Wrong: its turns come from more than one source chat.
  const merged = threads.filter((t) => t.names.length > 1);
  const wrong = merged.filter((t) => sources(t.turns).size > 1);
  console.log(`| ${same >= 1 ? "exact names only" : `cosine ${same}`} | ${tree.areas.length} | ${threads.length} | ${merged.length} | ${wrong.length} | ${purity(threads.map((t) => t.turns))} |`);
  if (process.env.SHOW) for (const t of threads.filter((t) => t.names.length > 1)) console.error(same, t.names.join(" + "), [...sources(t.turns)].join(","));
}


// Not in core, candidate next steps after cosine: within an area, threads whose names share their first content word
// (stemmed, the area's own words left out) join; or, looser, share any content word (joined transitively).
const tree = topicTree(history, { same: 2 });
for (const mode of ["first word", "any word"] as const) {
  const groups: { turn: number }[][] = [];
  let merged = 0, wrong = 0;
  for (const a of tree.areas) {
    const skip = new Set(a.names.flatMap((n) => contentWords(n)));
    const words = a.threads.map((t) => {
      const w = t.names.flatMap((n) => contentWords(n).filter((x) => !skip.has(x)));
      return new Set(mode === "first word" ? w.slice(0, 1) : w);
    });
    const parent = a.threads.map((_, i) => i);
    const root = (i: number): number => (parent[i] === i ? i : (parent[i] = root(parent[i]!)));
    for (let i = 0; i < words.length; i++) for (let j = 0; j < i; j++) if ([...words[i]!].some((w) => words[j]!.has(w))) parent[root(i)] = root(j);
    const byRoot = new Map<number, typeof a.threads>();
    a.threads.forEach((t, i) => byRoot.set(root(i), [...(byRoot.get(root(i)) ?? []), t]));
    for (const g of byRoot.values()) {
      const turns = g.flatMap((t) => t.turns);
      groups.push(turns);
      if (g.length > 1) (merged++, new Set(turns.map(chatOf)).size > 1 && wrong++);
      if (process.env.SHOW && g.length > 1) console.error(mode, "|", g.map((t) => t.name).join(" + "), "|", [...new Set(turns.map(chatOf))].join(","));
    }
  }
  console.log(`| ${mode} (not in core) | ${tree.areas.length} | ${groups.length} | ${merged} | ${wrong} | ${purity(groups)} |`);
}

// Not in core: a thread name never seen before, on a turn right after one in the same area, joins that turn's (first)
// thread in that area instead of starting its own. Uses order only: names stay apart when the area changed in between.
{
  const parent = new Map<string, string>();
  const root = (k: string): string => (parent.get(k) === undefined || parent.get(k) === k ? k : root(parent.get(k)!));
  const seen = new Set<string>();
  let prev: { area: string; key: string }[] = [];
  const turnsOf = new Map<string, { turn: number }[]>();
  history[0]!.turns.forEach((turn, i) => {
    if (turn.role !== "user") return;
    const ids = tree.byTurn.get(`${history[0]!.id}#${i}`) ?? [];
    const now = ids.map((t) => ({ area: t.area, key: t.id }));
    for (const t of now) {
      const before = prev.find((p) => p.area === t.area);
      if (!seen.has(t.key) && before && before.key !== t.key) parent.set(t.key, root(before.key));
      seen.add(t.key);
      const r = root(t.key);
      turnsOf.set(r, [...(turnsOf.get(r) ?? []), { turn: i }]);
    }
    prev = now;
  });
  const groups = [...turnsOf.values()];
  const joined = [...turnsOf.keys()].filter((r) => [...parent.values()].some((p) => root(p) === r));
  const wrong = joined.filter((r) => new Set(turnsOf.get(r)!.map(chatOf)).size > 1).length;
  console.log(`| new name after same area joins it (not in core) | ${tree.areas.length} | ${groups.length} | ${joined.length} | ${wrong} | ${purity(groups)} |`);
}

// Content merging: within an area, the two threads whose turns' centroids are closest join, again and again, while
// that cosine reaches the bar. A turn's vector is its text, or its text mixed with the reply after it (`+ reply`).
for (const withReply of [false, true])
  for (const bar of [0.9, 0.85, 0.8, 0.75, 0.7]) {
    const vec = (turn: number) => {
      const v = embed(history[0]!.turns[turn]!.content);
      if (!withReply) return v;
      const r = embed(history[0]!.turns[turn + 1]!.content);
      const out = v.map((x, j) => x + r[j]!);
      const n = Math.hypot(...out) || 1;
      return out.map((x) => x / n);
    };
    const tree = topicTree(history, { embed });
    const groups: { turn: number }[][] = [];
    let merged = 0, wrong = 0;
    for (const a of tree.areas) {
      let clusters = a.threads.map((t) => ({ n: 1, turns: t.turns as { turn: number }[], sum: t.turns.reduce((s, r) => s.map((x, j) => x + vec(r.turn)[j]!), new Float32Array(vec(0).length)) }));
      const unit = (v: Float32Array) => {
        const n = Math.hypot(...v) || 1;
        return v.map((x) => x / n);
      };
      for (;;) {
        let best = -Infinity, bi = -1, bj = -1;
        for (let i = 0; i < clusters.length; i++) for (let j = 0; j < i; j++) {
          const c = cosine(unit(clusters[i]!.sum), unit(clusters[j]!.sum));
          if (c > best) (best = c), (bi = i), (bj = j);
        }
        if (best < bar) break;
        const [x, y] = [clusters[bi]!, clusters[bj]!];
        clusters = clusters.filter((_, k) => k !== bi && k !== bj);
        clusters.push({ n: x.n + y.n, turns: [...x.turns, ...y.turns], sum: x.sum.map((v, k) => v + y.sum[k]!) });
      }
      for (const c of clusters) {
        groups.push(c.turns);
        if (c.n > 1) (merged++, new Set(c.turns.map(chatOf)).size > 1 && wrong++);
      }
    }
    console.log(`| content${withReply ? " + reply" : ""} ${bar} (not in core) | ${tree.areas.length} | ${groups.length} | ${merged} | ${wrong} | ${purity(groups)} |`);
  }
