// Research, not what the app does. How well Potion would file user turns the reply model didn't name (older history,
// side threads) under the nested `area / thread` topics it did. The app leaves such turns untagged (docs/decisions.md,
// 2026-11-30), since this filing is right too rarely on real chats; this keeps the measurement for any future backfill.
//
// Some labeled user turns get their true topic as their name, standing in for the reply model, and go through core's
// topicTree with merging off (the true names are tags that could read alike), so this measures filing only. The rest
// are filed: a turn's vector (mixed with the reply it answers, `reply` times) goes to the thread whose named turns'
// centroid is closest, if that cosine reaches `route`; a turn under 3 content words keeps the topics of the user turn
// before it in its session. Scored per thread (right, wrong, left unlabeled) and per area (filed into the right area).
//
// Truth is the LongMemEval session (first 20 dev haystacks, every --merge sessions glued into one so the topic changes
// mid-session; no projects, so one area per haystack and no area column), or with --chats DIR (pick-chats.ts fixtures,
// oldest first, split into sessions on 30-minute gaps like the web app) and --gold FILE ({"<chat id>": {"<turn>":
// "<area / thread>"}}; a label with no slash is a thread in its chat's area). Real chats and labels stay out of git.
//
//   node --experimental-strip-types evals/loop/topic-sort.ts [--model potion-base-8M] [--route 0.3,0.5] [--reply 0,3]
//       [--split late|alternate] [--chats evals/data/picked --gold evals/data/topic-gold.json]
//
// --split late (default) names only each thread's later half and scores the earlier half, so every scored run starts
// right after another thread's turns and has to notice the switch. --split alternate names every other labeled turn,
// so an unnamed turn's turn before always carries its true topic: it leaks the answer to the short-turn rule and
// flattered filing by about 17 points on LongMemEval (results/topic-sort.md). Kept only to compare with old numbers.

import { readdirSync, readFileSync } from "node:fs";
import { join as joinPath } from "node:path";
import { parseArgs } from "node:util";
import { contentWords, cosine, parseTopic, topicTree, type Embed, type Session } from "@beep/core";
import { loadEmbedder } from "../src/embedder.ts";
import type { ExportChat } from "../src/exports.ts";
import { loadLongMemEval } from "../src/longmemeval.ts";
import { DATA, devQuestions } from "./empty-rate.ts";

const list = (s: string) => s.split(",").map(Number);
const { values } = parseArgs({
  options: {
    model: { type: "string", default: "potion-base-8M" },
    route: { type: "string", default: "0,0.3,0.5,0.6" },
    reply: { type: "string", default: "0,3" },
    split: { type: "string", default: "late" },
    merge: { type: "string", default: "3" },
    chats: { type: "string" },
    gold: { type: "string" },
  },
});
const embed = loadEmbedder(values.model!);
const GAP = 30 * 60_000;
const MIN_WORDS = 3;
/** A label as topicTree ids it: lowercased `area / thread`. */
const norm = (label: string) => {
  const t = parseTopic(label);
  return t ? `${t.area} / ${t.thread}` : undefined;
};

/** Glues every n sessions into one; truth is each glued turn's original session, all in one area. */
function glue(sessions: Session[], n: number) {
  const truth = new Map<string, string>();
  const history: Session[] = [];
  for (let k = 0; k < sessions.length; k += n) {
    const glued: Session = { id: `glued-${k}`, turns: [] };
    for (const s of sessions.slice(k, k + n))
      for (const t of s.turns) truth.set(`${glued.id}#${glued.turns.push({ role: t.role, content: t.content }) - 1}`, norm(`haystack / ${s.id}`)!);
    history.push(glued);
  }
  return { history, truth };
}

/** Real chats as the web app would hold them: sessions split on 30-minute gaps; hand-labeled turns as truth. */
function realChats(dir: string, goldPath: string) {
  const chats: ExportChat[] = readdirSync(dir).filter((f) => f.endsWith(".json")).map((f) => JSON.parse(readFileSync(joinPath(dir, f), "utf8")));
  chats.sort((a, b) => a.created.localeCompare(b.created));
  const gold: Record<string, Record<string, string>> = JSON.parse(readFileSync(goldPath, "utf8"));
  const history: Session[] = [];
  const truth = new Map<string, string>();
  for (const chat of chats) {
    let session: Session | undefined;
    let last = 0;
    chat.turns.forEach((t, i) => {
      const at = t.time ? Date.parse(t.time) : last;
      if (!session || at - last > GAP) history.push((session = { id: `${chat.id}@${i}`, turns: [] }));
      last = at;
      const key = `${session.id}#${session.turns.push({ role: t.role, content: t.content }) - 1}`;
      const label = gold[chat.id]?.[String(i)];
      const topic = label && norm(label.includes("/") ? label : `${chat.id} / ${label}`);
      if (topic) truth.set(key, topic);
    });
  }
  return { history, truth };
}

/** a + w·b, normalized. */
function mix(a: Float32Array, b: Float32Array, w: number): Float32Array {
  const out = a.map((x, j) => x + w * b[j]!);
  const n = Math.hypot(...out);
  return n ? out.map((x) => x / n) : out;
}

/** Files every unnamed user turn under a named thread (or none): `${sessionId}#${turn}` → thread id. */
function file(history: Session[], e: Embed, route: number, reply: number): Map<string, string> {
  const vec = (s: Session, i: number) => {
    const before = s.turns[i - 1];
    const v = e(s.turns[i]!.content);
    return before?.role === "assistant" && reply ? mix(v, e(before.content), reply) : v;
  };
  const tree = topicTree(history, { same: 2 });
  const sums = new Map<string, Float32Array>();
  const of = new Map<string, string>();
  for (const s of history)
    s.turns.forEach((_, i) => {
      const id = tree.byTurn.get(`${s.id}#${i}`)?.[0]?.id;
      if (!id) return;
      of.set(`${s.id}#${i}`, id);
      const v = vec(s, i);
      const sum = sums.get(id) ?? sums.set(id, new Float32Array(v.length)).get(id)!;
      for (let j = 0; j < v.length; j++) sum[j]! += v[j]!;
    });
  const lengths = new Map([...sums].map(([id, sum]) => [id, Math.hypot(...sum) || 1]));
  for (const s of history) {
    let prev: string | undefined;
    s.turns.forEach((turn, i) => {
      if (turn.role !== "user") return;
      const key = `${s.id}#${i}`;
      let id = of.get(key);
      if (!id && contentWords(turn.content).length < MIN_WORDS) id = prev;
      else if (!id) {
        const v = vec(s, i);
        let score = -Infinity;
        for (const [t, sum] of sums) {
          const c = cosine(v, sum) / lengths.get(t)!;
          if (c > score) (score = c), (id = t);
        }
        if (score < route) id = undefined;
      }
      if (id) of.set(key, id);
      prev = id;
    });
  }
  return of;
}

/** Names some labeled user turns with their truth (see --split), then scores how the rest get filed. */
function score(history: Session[], truth: Map<string, string>, route: number, reply: number) {
  const keys = history.flatMap((s) => s.turns.flatMap((t, i) => (t.role === "user" && truth.has(`${s.id}#${i}`) ? [{ t, key: `${s.id}#${i}` }] : [])));
  const total = new Map<string, number>();
  for (const { key } of keys) total.set(truth.get(key)!, (total.get(truth.get(key)!) ?? 0) + 1);
  const seen = new Map<string, number>();
  const unnamed: string[] = [];
  keys.forEach(({ t, key }, k) => {
    const topic = truth.get(key)!;
    const nth = seen.set(topic, (seen.get(topic) ?? 0) + 1).get(topic)!;
    const named = values.split === "late" ? nth > total.get(topic)! / 2 : k % 2 === 0;
    if (named) t.topics = [topic];
    else (delete t.topics, unnamed.push(key));
  });
  const of = file(history, embed, route, reply);
  let right = 0, wrong = 0, area = 0;
  for (const key of unnamed) {
    const got = of.get(key);
    if (got === undefined) continue;
    if (got === truth.get(key)) right++;
    else wrong++;
    if (parseTopic(got)?.area === parseTopic(truth.get(key)!)?.area) area++;
  }
  return { right, wrong, area, n: unnamed.length };
}

const runs = values.chats
  ? [realChats(values.chats, values.gold!)]
  : devQuestions(loadLongMemEval(DATA)).slice(0, 20).map((q) => glue(q.sessions, Number(values.merge)));
const rows: string[] = [];
for (const reply of list(values.reply!))
  for (const route of list(values.route!)) {
    let right = 0, wrong = 0, area = 0, n = 0;
    for (const { history, truth } of runs) {
      const r = score(history, truth, route, reply);
      (right += r.right), (wrong += r.wrong), (area += r.area), (n += r.n);
    }
    const pct = (x: number, of = n) => `${((100 * x) / Math.max(1, of)).toFixed(1)}%`;
    rows.push(`| ${reply} | ${route} | ${pct(right)} | ${pct(wrong)} | ${pct(n - right - wrong)} | ${pct(right, right + wrong)} |${values.chats ? ` ${pct(area)} |` : ""}`);
    console.error(rows.at(-1));
  }
const truths = new Set(runs.flatMap((r) => [...r.truth.values()])).size;
const scored = runs.reduce((n, r) => n + score(r.history, r.truth, 0, 0).n, 0);
console.log(`Filing unnamed turns under nested topics (split ${values.split}), ${values.model}: ${values.chats ? `real chats against ${truths} hand-labeled threads` : `${runs.length} LongMemEval dev haystacks, sessions glued in ${values.merge}s, a session standing in for a thread`}; ${scored} turns scored\n`);
console.log(`| reply | route | right | wrong | unlabeled | right when filed |${values.chats ? " right area |" : ""}`);
console.log(`|---|---|---|---|---|---|${values.chats ? "---|" : ""}`);
console.log(rows.join("\n"));
