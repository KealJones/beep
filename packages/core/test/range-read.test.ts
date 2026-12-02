// search_history's range reads: every passage names its turn, and a turn ID reads the chat word for word around it or
// from it, capped at one search's size, through the same dispatch in every entry point.
import { test } from "node:test";
import assert from "node:assert/strict";
import { messagePrompt, newTurn, passageKey, PROFILES, rangeOf, readTurns, runLookup, searchBudget, searchHistory, sessionsOf, SEARCH_TOOL, type LogTurn, type Session } from "../src/index.ts";

const profile = { ...PROFILES.claude, embedSim: undefined };
const start = new Date("2026-11-28T15:00:00.000Z");
const log: LogTurn[] = [];
for (const [i, [q, r]] of [
  ["the deploy is red again", "A missing env var: DATABASE_URL."],
  ["which service?", "The billing worker."],
  ["can you fix it", "Added it to the worker's secrets."],
  ["is it green now", "Yes, all checks pass."],
  ["thanks!", "Anytime."],
].entries()) {
  const asked = newTurn("user", q!, new Date(start.getTime() + i * 60_000));
  log.push(asked, newTurn("assistant", r!, new Date(start.getTime() + i * 60_000 + 5_000), asked.id));
}
const history = sessionsOf(log);

test("every passage search_history and the packet return shows its turn ID", () => {
  const found = searchHistory(history, "missing env var deploy", profile);
  assert.ok(found.includes(`user [${log[0]!.id}]: the deploy is red again`), found);
  assert.ok(found.includes(`assistant [${log[1]!.id}]: A missing env var`));
  const { block } = messagePrompt({ system: "S", history, message: "what was the missing env var for the deploy?", profile, currentSessionId: "elsewhere" });
  assert.ok(block.includes(`[${log[1]!.id}]`), block);
});

test("around a turn ID: the turns before and after it, word for word, oldest first", () => {
  const text = readTurns(history, { around: log[4]!.id, before: 1, after: 2 }, searchBudget(profile));
  assert.deepEqual(text.split("\n").slice(1), [
    `assistant [${log[3]!.id}]: The billing worker.`,
    `user [${log[4]!.id}]: can you fix it`,
    `assistant [${log[5]!.id}]: Added it to the worker's secrets.`,
    `user [${log[6]!.id}]: is it green now`,
  ]);
  assert.match(text, /^### 2026\/11\/28/);
});

test("from one turn ID to another, and on to where the chat ends", () => {
  const text = readTurns(history, { from: log[2]!.id, to: log[3]!.id }, searchBudget(profile));
  assert.deepEqual(text.split("\n").slice(1), [`user [${log[2]!.id}]: which service?`, `assistant [${log[3]!.id}]: The billing worker.`]);
  assert.equal(readTurns(history, { from: log[7]!.id }, searchBudget(profile)).split("\n").length, 1 + 3);
  assert.match(readTurns(history, { around: "nope" }, 1000), /^No turn nope in past chats\./);
});

test("a read is capped at one search's size: around keeps the turn and drops the far ends, from/to says where to read on", () => {
  const long = (n: number) => `${"word ".repeat(600)}${n}`;
  const big: Session[] = [{ id: "s", date: "2026/11/01", turns: Array.from({ length: 12 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: long(i), id: `20261101-10000${String(i).padStart(4, "0")}-aaaa` }) as const) }];
  const budget = searchBudget({ searchResults: 1, segmentTokens: 2000 });
  const around = readTurns(big, { around: big[0]!.turns[6]!.id!, before: 5, after: 5 }, budget);
  assert.ok(Math.ceil(around.length / 3.5) <= budget);
  assert.ok(around.includes(`[${big[0]!.turns[6]!.id}]`));
  assert.ok(!around.includes(`[${big[0]!.turns[1]!.id}]`));
  const from = readTurns(big, { from: big[0]!.turns[0]!.id! }, budget);
  assert.ok(Math.ceil(from.length / 3.5) <= budget);
  assert.match(from, /\(More after this: read on with from "[^"]+"\.\)$/);
});

test("the tool takes a range through core's one dispatch, so the web chat, the CLI and the evals read the same", () => {
  assert.deepEqual(rangeOf({ around: "x", before: 2.7, after: -1 }), { around: "x", before: 2, after: 0, from: undefined, to: undefined });
  assert.equal(rangeOf({ query: "deploy" }), undefined);
  assert.deepEqual(Object.keys(SEARCH_TOOL.input_schema.properties), ["query", "around", "before", "after", "from", "to"]);
  const turn = messagePrompt({ system: "S", history, message: "what did we change", profile, currentSessionId: "elsewhere" });
  const read = runLookup("search_history", { around: log[4]!.id, before: 0, after: 0 }, turn)!;
  assert.equal(read, readTurns(history, { around: log[4]!.id, before: 0, after: 0 }, searchBudget(profile)));
  assert.equal(runLookup("search_history", { query: "deploy" }, turn), turn.search("deploy"));
});

test("turns without IDs (the evals' benchmark chats) get opaque names, never their session ids, and still read", () => {
  const bench: Session[] = [{ id: "answer_4be1b6b4_2", date: "2023/05/20", turns: [{ role: "user", content: "I adopted a cat named Luna." }, { role: "assistant", content: "Congrats on Luna!" }] }];
  const found = searchHistory(bench, "cat named Luna", profile);
  assert.doesNotMatch(found, /answer_/);
  const key = passageKey("answer_4be1b6b4_2", 1);
  assert.match(key, /^t[0-9a-z]+$/);
  assert.ok(found.includes(`[${key}]`));
  assert.match(readTurns(bench, { around: key, before: 1, after: 0 }, 1000), /user \[t[0-9a-z]+\]: I adopted a cat named Luna\.\nassistant \[t[0-9a-z]+\]: Congrats on Luna!$/);
});

test("from and to take days: a day alone reads that day, a span reads every day in it", () => {
  const days: Session[] = ["2026/11/29 (Sun)", "2026/11/30 (Mon)", "2026/12/01 (Tue) 09:15", "2026/12/02 (Wed)"].map((date, i) => ({
    id: `s${i}`,
    date,
    turns: [
      { role: "user" as const, content: `question ${i}`, id: `q${i}` },
      { role: "assistant" as const, content: `answer ${i}`, id: `a${i}` },
    ],
  }));
  const one = readTurns(days, { from: "2026-12-01" }, 1000);
  assert.match(one, /user \[q2\]: question 2\nassistant \[a2\]: answer 2/);
  assert.ok(!one.includes("question 1") && !one.includes("question 3"), one);
  const span = readTurns(days, { from: "2026/11/30", to: "2026/12/01" }, 1000);
  assert.ok(span.includes("[q1]") && span.includes("[a2]") && !span.includes("[q0]") && !span.includes("[q3]"), span);
  // A day with no chat starts at the next day that has one; a span with none says so.
  assert.ok(readTurns(days, { from: "2026/11/01", to: "2026/11/29" }, 1000).includes("[q0]"));
  assert.match(readTurns(days, { from: "2026/12/05" }, 1000), /^No turns on 2026\/12\/05/);
  // A turn ID and a day mix.
  assert.ok(readTurns(days, { from: "a1", to: "2026/12/01" }, 1000).startsWith("### 2026/11/30 (Mon)\nassistant [a1]"));
  assert.deepEqual(rangeOf({ from: "2026/12/01" }), { around: undefined, before: undefined, after: undefined, from: "2026/12/01", to: undefined });
});
