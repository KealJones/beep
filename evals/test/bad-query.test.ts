// The bad-query set: its cases are the app's own prompt for a reworded message, the free check tells a case that tests
// something from one that doesn't, and the summary scores the reader's own searches.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PROFILES, type Session } from "@beep/core";
import { firstMessages } from "../src/arms.ts";
import { badQueryQuestions, badQueryTable, checkCases, CONTROL, holdsEvidence, missesEvidence, type BadQueryCase } from "../src/bad-query.ts";
import { judgePrompt } from "../src/judge.ts";
import { EstimatingModel } from "../src/estimate.ts";
import type { Question } from "../src/longmemeval.ts";
import { runEval } from "../src/run.ts";
import { main } from "../src/cli.ts";

const filler = (i: number): Session => ({
  id: `chat-${i + 1}`,
  date: `2023/04/${String(i + 1).padStart(2, "0")} (Sat) 10:00`,
  turns: [
    { role: "user", content: `can you help me plan a garden bed, number ${i}? thinking tomatoes and basil` },
    { role: "assistant", content: `Sure. Bed ${i}: tomatoes need six hours of sun. ${"Water deeply twice a week. ".repeat(20)}` },
  ],
});

const original: Question = {
  id: "q1",
  type: "single-session-user",
  question: "What play did I attend at the community theater?",
  date: "2023/05/30 (Tue) 23:40",
  answer: "The Glass Menagerie",
  abstention: false,
  sessions: [
    ...Array.from({ length: 10 }, (_, i) => filler(i)),
    { id: "chat-11", date: "2023/04/20 (Thu) 09:00", turns: [{ role: "user", content: "The play I attended at the community theater was The Glass Menagerie." }, { role: "assistant", content: "A classic!" }] },
  ],
  evidence: { sessions: ["chat-11"], turns: ["chat-11#0"] },
};

const cases: BadQueryCase[] = [
  { id: "vague", question: "q1", kind: "vague", message: "what was the name of that show again?" },
  { id: "notbad", question: "q1", kind: "paraphrased", message: "Which play did I see at the theater?" },
];
const profile = PROFILES.claude;

test("each case asks its message on the original's history and is judged on the original question; one control per question", () => {
  const qs = badQueryQuestions([original], cases);
  assert.deepEqual(qs.map((q) => [q.id, q.kind, q.question]), [
    ["vague", "vague", cases[0]!.message],
    ["notbad", "paraphrased", cases[1]!.message],
    [`q1${CONTROL}`, "original", original.question],
  ]);
  assert.equal(qs[0]!.sessions, original.sessions);
  assert.equal(qs[0]!.answer, original.answer);
  assert.match(judgePrompt(qs[0]!, "It was The Glass Menagerie."), /Question: What play did I attend at the community theater\?/);
  assert.doesNotMatch(judgePrompt(qs[0]!, "x"), /name of that show/);
  assert.throws(() => badQueryQuestions([original], [{ ...cases[0]!, question: "nope" }]), /no LongMemEval question nope/);
});

test("the prefetched query is the app's own for the message, and the check keeps only cases that miss but stay findable", () => {
  const qs = badQueryQuestions([original], cases);
  // The query only shows as a call in the packet-tools form (#49 made the block the default).
  const { messages } = firstMessages("packet", qs[0]!, { ...profile, packetAs: "tools" });
  assert.match(JSON.stringify(messages), /"input":\{"query":"what was the name of that show again\?"\}/);
  const [vague, notbad, control] = checkCases(qs, profile);
  assert.deepEqual([vague!.misses, vague!.findable], [true, true]);
  assert.equal(vague!.prefetchQuery, cases[0]!.message);
  // A rewording that still finds the evidence doesn't test a rerun.
  assert.equal(notbad!.misses, false);
  assert.deepEqual([control!.kind, control!.misses, control!.findable], ["original", false, true]);
});

test("evidence counts as held only whole and as missed only when no piece of it is there", () => {
  const text = "The play I attended at the community theater was The Glass Menagerie.";
  assert.ok(holdsEvidence(original, `x\n${text}\ny`, 400));
  assert.ok(!missesEvidence(original, text, 400));
  assert.ok(missesEvidence(original, "something else", 400));
  const long = { ...original, sessions: [{ id: "chat-11", turns: [{ role: "user" as const, content: `${"word ".repeat(1200)}\n\n${"other ".repeat(1200)}` }] }] };
  const first = "word ".repeat(1200).trim();
  assert.ok(!holdsEvidence(long, first, 400) && !missesEvidence(long, first, 400));
});

class Searcher extends EstimatingModel {
  query: string;
  constructor(query: string) {
    super(true);
    this.query = query;
  }
  override async complete(req: Parameters<EstimatingModel["complete"]>[0]) {
    const res = await super.complete(req);
    if (!res.toolCalls.length) return res;
    const tool = { ...res.toolCalls[0]!, input: { query: this.query } };
    return { ...res, toolCalls: [tool], content: [{ type: "tool_use" as const, ...tool }] };
  }
}

test("a run records the reader's own queries, and the summary says whether one of them found the evidence", async () => {
  const qs = badQueryQuestions([original], cases.slice(0, 1));
  const base = { arms: ["packet" as const], reader: "claude-haiku-5-5", judgeModel: "claude-opus-5-5", profile, concurrency: 1 };
  const good = await runEval(qs, { ...base, model: new Searcher("play attended community theater") });
  assert.deepEqual(good[0]!.queries, Array(profile.maxToolRounds).fill("play attended community theater"));
  // The transcript keeps each call's input and what came back.
  assert.deepEqual(good[0]!.tools!.map((t) => t.input), good[0]!.queries!.map((query) => ({ query })));
  assert.ok(good[0]!.tools!.every((t) => t.name === "search_history" && t.output.length > 0));
  assert.match(badQueryTable(good, qs, profile), /\| vague \| 1 \| 100% \| 100% \| 100% \| 100% \|/);
  const bad = await runEval(qs, { ...base, model: new Searcher("show name") });
  assert.match(badQueryTable(bad, qs, profile), /\| vague \| 1 \| 100% \| 100% \| 0% \| 100% \|/);
});

test("the committed set's cases name dev questions, have unique ids and a known kind", () => {
  const set = JSON.parse(readFileSync(new URL("../sets/bad-query/cases.json", import.meta.url), "utf8")) as { cases: BadQueryCase[] };
  const dev = new Set((JSON.parse(readFileSync(new URL("../slices/longmemeval-s-dev50.json", import.meta.url), "utf8")) as { ids: string[] }).ids);
  assert.equal(new Set(set.cases.map((c) => c.id)).size, set.cases.length);
  for (const c of set.cases) {
    assert.ok(dev.has(c.question), `${c.id}: ${c.question} isn't a dev question`);
    assert.ok(["paraphrased", "wrong-entity", "vague"].includes(c.kind), c.id);
  }
});

test("the bad-query set refuses --no-tools, since a reader that can't search can't search again", async () => {
  const errors: string[] = [];
  const error = console.error;
  console.error = (...a: unknown[]) => void errors.push(a.join(" "));
  try {
    assert.equal(await main(["estimate", "--set", "bad-query", "--no-tools"]), 1);
  } finally {
    console.error = error;
  }
  assert.match(errors.join("\n"), /can't run with --no-tools/);
});
