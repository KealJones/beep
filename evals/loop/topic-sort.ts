// How well core's topic sorter (labels.ts) files turns the reply model didn't name (older history, side threads) under
// the topics it did. Every other labeled user turn gets its true topic as its name, standing in for the reply model;
// the rest are left unnamed and scored: filed under the right topic, the wrong one, or left unlabeled. Name merging is
// off here (the true topics are short tags that could read alike), so this only measures filing.
//
// Truth is the LongMemEval session (dev slice, every --merge sessions glued into one so the topic changes mid-session),
// or with --chats DIR (pick-chats.ts fixtures, oldest first, split into sessions on 30-minute gaps like the web app) and
// --gold FILE ({"<chat id>": {"<turn>": "<topic>"}}) hand labels. Real chats and their labels stay out of the repo.
//
//   node --experimental-strip-types evals/loop/topic-sort.ts [--model potion-base-8M] [--route 0.3,0.5] [--reply 0,3]
//       [--stay 0,0.1] [--split alternate|late] [--chats evals/data/picked --gold evals/data/topic-gold.json]
//
// --split alternate names every other labeled turn, so an unnamed turn's previous turn always carries its true topic:
// fine for routing, but it hands --stay the answer. --split late names only each topic's later half, so the earlier
// half is scored and its turn before is a guess or another topic's name, which --stay has to see past.
//
// Before names came from the reply model, this scored Potion finding topics on its own (git show dd773ab:evals/loop/topic-sort.ts).

import { readdirSync, readFileSync } from "node:fs";
import { join as joinPath } from "node:path";
import { parseArgs } from "node:util";
import { labelTopics, type Session } from "@beep/core";
import { loadEmbedder } from "../src/embedder.ts";
import type { ExportChat } from "../src/exports.ts";
import { loadLongMemEval } from "../src/longmemeval.ts";
import { DATA, devQuestions } from "./empty-rate.ts";

const list = (s: string) => s.split(",").map(Number);
const { values } = parseArgs({
  options: {
    model: { type: "string", default: "potion-base-8M" },
    route: { type: "string", default: "0,0.2,0.3,0.4,0.5,0.6" },
    reply: { type: "string", default: "0,3" },
    stay: { type: "string", default: "0" },
    split: { type: "string", default: "alternate" },
    merge: { type: "string", default: "3" },
    chats: { type: "string" },
    gold: { type: "string" },
  },
});
const embed = loadEmbedder(values.model!);
const GAP = 30 * 60_000;

/** Glues every n sessions into one; `truth` gives each glued turn's original session. */
function glue(sessions: Session[], n: number) {
  const truth = new Map<string, string>();
  const history: Session[] = [];
  for (let k = 0; k < sessions.length; k += n) {
    const glued: Session = { id: `glued-${k}`, turns: [] };
    for (const s of sessions.slice(k, k + n))
      for (const t of s.turns) truth.set(`${glued.id}#${glued.turns.push({ ...t }) - 1}`, s.id);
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
      if (label) truth.set(key, label);
    });
  }
  return { history, truth };
}

/** Names some labeled user turns with their truth (see --split), then scores how the rest get filed. */
function score(history: Session[], truth: Map<string, string>, route: number, reply: number, stay: number) {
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
  const { of, topics } = labelTopics(history, embed, { route, reply, stay, same: 2 });
  const name = new Map(topics.map((t) => [t.id, t.name]));
  let right = 0, wrong = 0;
  for (const key of unnamed) {
    const got = of.get(key)?.[0];
    if (got === undefined) continue;
    if (name.get(got) === truth.get(key)) right++;
    else wrong++;
  }
  return { right, wrong, n: unnamed.length };
}

const runs = values.chats
  ? [realChats(values.chats, values.gold!)]
  : devQuestions(loadLongMemEval(DATA)).slice(0, 20).map((q) => glue(q.sessions, Number(values.merge)));
const rows: string[] = [];
for (const reply of list(values.reply!))
  for (const route of list(values.route!))
    for (const stay of list(values.stay!)) {
      let right = 0, wrong = 0, n = 0;
      for (const { history, truth } of runs) {
        const r = score(history, truth, route, reply, stay);
        (right += r.right), (wrong += r.wrong), (n += r.n);
      }
      const pct = (x: number, of = n) => `${((100 * x) / Math.max(1, of)).toFixed(1)}%`;
      rows.push(`| ${reply} | ${route} | ${stay} | ${pct(right)} | ${pct(wrong)} | ${pct(n - right - wrong)} | ${pct(right, right + wrong)} |`);
      console.error(rows.at(-1));
    }
const truths = new Set(runs.flatMap((r) => [...r.truth.values()])).size;
console.log(`Filing unnamed turns (split ${values.split}), ${values.model}: ${values.chats ? `real chats against ${truths} hand-labeled topics` : `${runs.length} LongMemEval dev haystacks, sessions glued in ${values.merge}s`}\n`);
console.log("| reply | route | stay | right | wrong | unlabeled | right when filed |");
console.log("|---|---|---|---|---|---|---|");
console.log(rows.join("\n"));
