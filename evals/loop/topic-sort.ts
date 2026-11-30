// Sets core's topic sorter thresholds (labels.ts) on the dev slice. Each LongMemEval session is a separate chat about one
// thing, so a session stands in for a topic: a good sort puts a session's user turns together (recall) and keeps other
// sessions out (precision), scored over pairs of judged turns. Sessions that happen to share a subject count against
// precision, so the numbers are a floor. Every --merge sessions are glued into one, so the topic also changes mid-session
// the way it does in one long chat; without that, never leaving the current topic (a big --stay) looks best. Mixed turns are made by gluing a sentence from one session's turn onto another's;
// a hit is a mixed turn labeled with both sessions' main topics. False extras are single-session turns given more than one
// label.
//
// --chats DIR sorts real chats instead (pick-chats.ts fixtures, oldest first, split into sessions on 30-minute gaps like
// the web app). Truth is each turn's chat, or with --gold FILE ({"<chat id>": {"<turn>": "<topic>"}}) hand labels, scored
// only over the labeled turns. Both stay under evals/data/: they're real chats.
//
//   node --experimental-strip-types evals/loop/topic-sort.ts [--model potion-base-8M] [--join 0.4,0.5] [--stay 0,0.1]
//       [--side 0.5,0.6] [--chats evals/data/picked [--gold evals/data/topic-gold.json]]

import { readdirSync, readFileSync } from "node:fs";
import { join as joinPath } from "node:path";
import { parseArgs } from "node:util";
import { labelTopics, type LabelOptions, type Session } from "@beep/core";
import { loadEmbedder } from "../src/embedder.ts";
import type { ExportChat } from "../src/exports.ts";
import { loadLongMemEval } from "../src/longmemeval.ts";
import { DATA, devQuestions } from "./empty-rate.ts";

const list = (s: string) => s.split(",").map(Number);
const { values } = parseArgs({
  options: {
    model: { type: "string", default: "potion-base-8M" },
    join: { type: "string", default: "0.45,0.5,0.55" },
    stay: { type: "string", default: "0.3,0.4,0.5" },
    side: { type: "string", default: "0.7" },
    merge: { type: "string", default: "3" },
    reply: { type: "string", default: "0,3" },
    center: { type: "string", default: "0,1" },
    chats: { type: "string" },
    gold: { type: "string" },
  },
});
const embed = loadEmbedder(values.model!);

const sentencesOf = (text: string) => text.split(/(?<=[.!?])\s+|\n+/).filter((s) => s.trim());

/** Glues every n sessions into one; `source` gives each glued turn's original session. */
function glue(sessions: Session[], n: number) {
  const source = new Map<string, string>();
  const out: Session[] = [];
  for (let k = 0; k < sessions.length; k += n) {
    const glued: Session = { id: `glued-${k}`, turns: [] };
    for (const s of sessions.slice(k, k + n))
      for (const t of s.turns) source.set(`${glued.id}#${glued.turns.push(t) - 1}`, s.id);
    out.push(glued);
  }
  return { history: out, source };
}

/** Glues the first sentence of an earlier session B's first user turn onto session A's first user turn, cutting A there. */
function mixed(history: Session[], o: LabelOptions) {
  const users = history.map((s) => s.turns.map((t, i) => ({ s, i, t })).filter((x) => x.t.role === "user" && sentencesOf(x.t.content).length >= 1));
  let hits = 0, n = 0;
  for (let k = 0; k + 1 < users.length && n < 6; k += 2) {
    // B comes first, so its topic exists by the time A's mixed turn is sorted.
    const b = users[k]![0], a = users[k + 1]![0];
    if (!a || !b) continue;
    const glued = `${a.t.content}\n${sentencesOf(b.t.content)[0]}`;
    const probe = history.map((s) => (s === a.s ? { ...s, turns: [...s.turns.slice(0, a.i), { role: "user" as const, content: glued }] } : s));
    const { of } = labelTopics(probe, embed, o);
    const main = (sid: string) => {
      const c = new Map<number, number>();
      for (const [key, ids] of of) if (key.startsWith(`${sid}#`)) c.set(ids[0]!, (c.get(ids[0]!) ?? 0) + 1);
      return [...c].sort((x, y) => y[1] - x[1])[0]?.[0];
    };
    const got = of.get(`${a.s.id}#${a.i}`) ?? [];
    const want = [main(a.s.id), main(b.s.id)];
    n++;
    if (want[0] !== want[1] && want.every((t) => t !== undefined && got.includes(t))) hits++;
  }
  return { hits, n };
}

const GAP = 30 * 60_000;

/** Real chats as the web app would hold them: sessions split on 30-minute gaps; truth per turn key. */
function realChats(dir: string, goldPath?: string) {
  const chats: ExportChat[] = readdirSync(dir).filter((f) => f.endsWith(".json")).map((f) => JSON.parse(readFileSync(joinPath(dir, f), "utf8")));
  chats.sort((a, b) => a.created.localeCompare(b.created));
  const gold: Record<string, Record<string, string>> | undefined = goldPath && JSON.parse(readFileSync(goldPath, "utf8"));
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
      const label = gold ? gold[chat.id]?.[String(i)] : chat.id;
      if (label) truth.set(key, label);
    });
  }
  return { history, truth };
}

/** Pairwise precision and recall of main labels against `truth`, over the turns that have both. */
function score(history: Session[], truth: Map<string, string>, o: LabelOptions) {
  const { of, topics } = labelTopics(history, embed, o);
  let tp = 0, fp = 0, fn = 0;
  const items = [...of].flatMap(([key, ids]) => (truth.has(key) ? [{ truth: truth.get(key)!, topic: ids[0]! }] : []));
  for (let a = 0; a < items.length; a++)
    for (let b = a + 1; b < items.length; b++) {
      const same = items[a]!.truth === items[b]!.truth, together = items[a]!.topic === items[b]!.topic;
      if (same && together) tp++;
      else if (together) fp++;
      else if (same) fn++;
    }
  const extras = [...of.values()].filter((ids) => ids.length > 1).length;
  return { tp, fp, fn, topics: topics.length, truths: new Set(items.map((i) => i.truth)).size, scored: items.length, extras, judged: of.size };
}

const grid = list(values.center!).flatMap((c) => list(values.reply!).flatMap((reply) => list(values.join!).flatMap((join) => list(values.stay!).flatMap((stay) => list(values.side!).map((side) => ({ center: !!c, reply, join, stay, side }))))));

if (values.chats) {
  const { history, truth } = realChats(values.chats, values.gold);
  const rows: string[] = [];
  for (const o of grid) {
    const r = score(history, truth, o);
    const P = r.tp / (r.tp + r.fp), R = r.tp / (r.tp + r.fn), F = (2 * P * R) / (P + R);
    rows.push(`| ${o.center ? "yes" : "no"} | ${o.reply} | ${o.join} | ${o.stay} | ${o.side} | ${P.toFixed(3)} | ${R.toFixed(3)} | ${F.toFixed(3)} | ${r.topics} | ${((100 * r.extras) / r.judged).toFixed(1)}% |`);
    console.error(rows.at(-1));
  }
  const r = score(history, truth, {});
  console.log(`Topic sort on ${history.length} sessions of real chats, ${values.model}; ${r.scored} turns scored against ${r.truths} ${values.gold ? "hand-labeled topics" : "chats"}\n`);
  console.log("| centered | reply | join | stay | side | precision | recall | F1 | topics | extra labels |");
  console.log("|---|---|---|---|---|---|---|---|---|---|");
  console.log(rows.join("\n"));
  process.exit(0);
}

const dev = devQuestions(loadLongMemEval(DATA));
const rows: string[] = [];
for (const o of grid) {
      let tp = 0, fp = 0, fn = 0, topics = 0, sessions = 0, extras = 0, judged = 0, hits = 0, n = 0;
      for (const q of dev.slice(0, 20)) {
        const { history, source } = glue(q.sessions, Number(values.merge));
        const p = score(history, source, o);
        (tp += p.tp), (fp += p.fp), (fn += p.fn), (topics += p.topics), (sessions += p.truths), (extras += p.extras), (judged += p.judged);
        const m = mixed(q.sessions, o);
        (hits += m.hits), (n += m.n);
      }
      const P = tp / (tp + fp), R = tp / (tp + fn), F = (2 * P * R) / (P + R);
      rows.push(`| ${o.center ? "yes" : "no"} | ${o.reply} | ${o.join} | ${o.stay} | ${o.side} | ${P.toFixed(3)} | ${R.toFixed(3)} | ${F.toFixed(3)} | ${(topics / sessions).toFixed(2)} | ${((100 * extras) / judged).toFixed(1)}% | ${hits}/${n} |`);
      console.error(rows.at(-1));
    }
console.log(`Topic sort on ${Math.min(20, dev.length)} dev haystacks, ${values.model}\n`);
console.log("| centered | reply | join | stay | side | precision | recall | F1 | topics/session | false extras | mixed hits |");
console.log("|---|---|---|---|---|---|---|---|---|---|---|");
console.log(rows.join("\n"));
