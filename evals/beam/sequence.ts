// The sequence section on BEAM, free (no model calls): which questions the detector fires on, per category, and for
// each one that fires, how many of its evidence user turns the section lists and whether every one lies between the
// first and last IDs it names (so a range read from one to the other covers it).
// node --experimental-strip-types evals/beam/sequence.ts [--split 100K] [--conversations 7,3]
// Prints markdown. Needs evals/data/beam/<split>.jsonl (evals/scripts/prep-beam.py) and the meaning model.

import { parseArgs } from "node:util";
import { buildPacket, profileByName, sequenceScore } from "@beep/core";
import { askedAt } from "../src/arms.ts";
import { beamQuestions, loadBeamFile, pickConversations } from "../src/beam.ts";
import { embedderFor } from "../src/embedder.ts";

const { values } = parseArgs({ options: { split: { type: "string", default: "100K" }, conversations: { type: "string" } } });
const profile = profileByName("claude")!;
const embed = embedderFor(profile);
if (!embed || !profile.sequence) throw new Error("needs the meaning model (evals/scripts/fetch-embedders.sh) and a profile with sequence on");
const floor = profile.sequence.floor;

const all = loadBeamFile(`evals/data/beam/${values.split}.jsonl`);
const convs = values.conversations ? pickConversations(all, { conversations: values.conversations.split(",") }) : all;
const byType = new Map<string, { n: number; fired: number; scores: number[] }>();
const rows: string[] = [];
for (const c of convs) {
  for (const q of beamQuestions(c)) {
    const score = sequenceScore(q.question, embed);
    const t = byType.get(q.type) ?? { n: 0, fired: 0, scores: [] };
    byType.set(q.type, t);
    t.n++;
    t.scores.push(score);
    const fired = score >= floor;
    if (fired) t.fired++;
    if (!fired && q.type !== "event_ordering") continue;
    const p = buildPacket({ history: q.sessions, message: q.question, profile, currentSessionId: q.current, now: askedAt(q), embed });
    const at = (k: string) => {
      const [s, i] = k.split("#");
      return { s: q.sessions.findIndex((x) => x.id === s), i: Number(i) };
    };
    // Evidence user turns: BEAM lists both sides of an exchange; the section lists user turns only.
    const ev = q.evidence.turns.map(at).filter(({ s, i }) => q.sessions[s]?.turns[i]?.role === "user");
    const listed = new Set(p.sequence.map((e) => `${q.sessions.findIndex((x) => x.id === e.sessionId)}#${e.turn}`));
    const first = p.sequence[0] && at(`${p.sequence[0].sessionId}#${p.sequence[0].turn}`);
    const last = p.sequence.at(-1) && at(`${p.sequence.at(-1)!.sessionId}#${p.sequence.at(-1)!.turn}`);
    const before = (a: { s: number; i: number }, b: { s: number; i: number }) => a.s < b.s || (a.s === b.s && a.i <= b.i);
    const inSpan = first && last ? ev.filter((e) => before(first, e) && before(e, last)).length : 0;
    const shown = ev.filter((e) => listed.has(`${e.s}#${e.i}`)).length;
    const lines = p.sequence.length;
    rows.push(`| ${q.id} | ${score.toFixed(3)} | ${fired ? "yes" : "no"} | ${fired ? `${lines}` : ""} | ${fired ? `${shown}/${ev.length}` : ""} | ${fired ? `${inSpan}/${ev.length}` : ""} | ${q.question.replace(/\s+/g, " ").replace(/\|/g, "/").slice(0, 160)} |`);
  }
}

console.log(`# Sequence section on BEAM-${values.split} (${convs.length} conversations, floor ${floor})\n`);
console.log("| Category | Questions | Fires | Lowest | Median | Highest |\n|---|---|---|---|---|---|");
for (const [type, t] of [...byType].sort()) {
  const s = [...t.scores].sort((a, b) => a - b);
  console.log(`| ${type} | ${t.n} | ${t.fired} | ${s[0]!.toFixed(3)} | ${s[Math.floor(s.length / 2)]!.toFixed(3)} | ${s.at(-1)!.toFixed(3)} |`);
}
console.log("\nEvery event-ordering question, and every other question it fires on. Listed and in span count the question's evidence user turns.\n");
console.log("| Question | Score | Fires | Lines | Evidence listed | Evidence in span | Text |\n|---|---|---|---|---|---|---|");
for (const r of rows) console.log(r);
