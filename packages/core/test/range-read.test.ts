// search_history's range reads: every passage names its turn, and a turn ID reads the chat word for word around it or
// from it, capped at one search's size, through the same dispatch in every entry point.
import { test } from "node:test";
import assert from "node:assert/strict";
import { messagePrompt, newTurn, passageKey, PROFILES, rangeOf, readTurns, whenOf, runLookup, searchBudget, searchHistory, sessionsOf, SEARCH_TOOL, SHELLESS_LOOKUP_TOOLS, LOOKUP_TOOLS, type LogTurn, type Session } from "../src/index.ts";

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
/** How passages name a turn: the tag that ends its ID. */
const tag = (id: string) => id.slice(id.lastIndexOf("-") + 1);

test("every passage search_history and the packet return shows its turn ID", () => {
  const found = searchHistory(history, "missing env var deploy", profile);
  assert.ok(found.includes(`user [${tag(log[0]!.id!)}]: the deploy is red again`), found);
  assert.ok(found.includes(`assistant [${tag(log[1]!.id!)}]: A missing env var`));
  const { block } = messagePrompt({ system: "S", history, message: "what was the missing env var for the deploy?", profile, currentSessionId: "elsewhere" });
  assert.ok(block.includes(`[${tag(log[1]!.id!)}]`), block);
});

test("around a turn ID: the turns before and after it, word for word, oldest first", () => {
  const text = readTurns(history, { around: log[4]!.id, before: 1, after: 2 }, searchBudget(profile));
  assert.deepEqual(text.split("\n").slice(1), [
    `assistant [${tag(log[3]!.id!)}]: The billing worker.`,
    `user [${tag(log[4]!.id!)}]: can you fix it`,
    `assistant [${tag(log[5]!.id!)}]: Added it to the worker's secrets.`,
    `user [${tag(log[6]!.id!)}]: is it green now`,
  ]);
  assert.match(text, /^### 2026\/11\/28/);
});

test("from one turn ID to another, and on to where the chat ends", () => {
  const text = readTurns(history, { from: log[2]!.id, to: log[3]!.id }, searchBudget(profile));
  assert.deepEqual(text.split("\n").slice(1), [`user [${tag(log[2]!.id!)}]: which service?`, `assistant [${tag(log[3]!.id!)}]: The billing worker.`]);
  assert.equal(readTurns(history, { from: log[7]!.id }, searchBudget(profile)).split("\n").length, 1 + 3);
  assert.match(readTurns(history, { around: "nope" }, 1000), /^No turn nope in past chats\./);
});

test("a read is capped at one search's size: around keeps the turn and drops the far ends, from/to says where to read on", () => {
  const long = (n: number) => `${"word ".repeat(600)}${n}`;
  const big: Session[] = [{ id: "s", date: "2026/11/01", turns: Array.from({ length: 12 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: long(i), id: `20261101-10000${String(i).padStart(4, "0")}-a${String(i).padStart(3, "0")}` }) as const) }];
  const budget = searchBudget({ searchResults: 1, segmentTokens: 2000 });
  const around = readTurns(big, { around: big[0]!.turns[6]!.id!, before: 5, after: 5 }, budget);
  assert.ok(Math.ceil(around.length / 3.5) <= budget);
  assert.ok(around.includes(`[${tag(big[0]!.turns[6]!.id!)}]`));
  assert.ok(!around.includes(`[${tag(big[0]!.turns[1]!.id!)}]`));
  const from = readTurns(big, { from: big[0]!.turns[0]!.id! }, budget);
  assert.ok(Math.ceil(from.length / 3.5) <= budget);
  assert.match(from, /\(More after this: read on with from "[^"]+", or run search_history in bash to put it all in a file and grep it\.\)$/);
});

test("with no Beep shell (Claude Code), the read note and search_history's description say nothing of bash; with one, both do", () => {
  const big: Session[] = [{ id: "s", date: "2026/11/01", turns: Array.from({ length: 12 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: `${"word ".repeat(600)}${i}`, id: `20261101-10000${String(i).padStart(4, "0")}-a${String(i).padStart(3, "0")}` }) as const) }];
  const budget = searchBudget({ searchResults: 1, segmentTokens: 2000 });
  const range = { from: big[0]!.turns[0]!.id! };
  assert.match(readTurns(big, range, budget, false), /\(More after this: read on with from "[^"]+"\.\)$/);
  assert.match(readTurns(big, range, budget), /in bash/);
  const [bare, ...rest] = SHELLESS_LOOKUP_TOOLS;
  assert.doesNotMatch(bare!.description, /bash|\/tmp/);
  assert.match(SEARCH_TOOL.description, /run it in bash/);
  assert.ok(SEARCH_TOOL.description.startsWith(bare!.description), "the same text, the shell line cut off");
  assert.deepEqual(rest, LOOKUP_TOOLS.slice(1));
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

test("from and to take dates and times; an empty from is the earliest turn, an empty or missing to the latest", () => {
  const days: Session[] = ["2026/11/29 (Sun)", "2026/11/30 (Mon)", "2026/12/01 (Tue) 09:15", "2026/12/02 (Wed)"].map((date, i) => ({
    id: `s${i}`,
    date,
    turns: [
      { role: "user" as const, content: `question ${i}`, id: `q${i}` },
      { role: "assistant" as const, content: `answer ${i}`, id: `a${i}` },
    ],
  }));
  // A date alone covers the whole day at either end.
  const one = readTurns(days, { from: "2026-12-01", to: "2026/12/01" }, 1000);
  assert.match(one, /user \[q2\]: question 2\nassistant \[a2\]: answer 2/);
  assert.ok(!one.includes("question 1") && !one.includes("question 3"), one);
  const span = readTurns(days, { from: "2026/11/30", to: "2026/12/01" }, 1000);
  assert.ok(span.includes("[q1]") && span.includes("[a2]") && !span.includes("[q0]") && !span.includes("[q3]"), span);
  // Times: the 09:15 session is in from 09:00 and to 09:15, out from 09:16 and to 09:14.
  assert.ok(readTurns(days, { from: "2026/12/01 09:00", to: "2026/12/01 9:15" }, 1000).includes("[q2]"));
  assert.match(readTurns(days, { from: "2026/12/01 09:16", to: "2026/12/01 23:59" }, 1000), /^No turns from 2026\/12\/01 09:16/);
  assert.match(readTurns(days, { from: "2026/12/01", to: "2026/12/01 9:14am" }, 1000), /^No turns/);
  // Empty ends: the start, the end, everything.
  const toNov30 = readTurns(days, { from: "", to: "2026/11/30" }, 1000);
  assert.ok(toNov30.includes("[q0]") && toNov30.includes("[a1]") && !toNov30.includes("[q2]"), toNov30);
  const sinceDec1 = readTurns(days, { from: "2026/12/01", to: "" }, 1000);
  assert.ok(sinceDec1.includes("[q2]") && sinceDec1.includes("[a3]") && !sinceDec1.includes("[a1]"), sinceDec1);
  assert.equal(readTurns(days, { from: "2026/12/01" }, 1000), sinceDec1);
  const everything = readTurns(days, { from: "", to: "" }, 1000);
  assert.ok(everything.includes("[q0]") && everything.includes("[a3]"), everything);
  // A turn ID and a date mix; a day with no chat starts at the next one that has some.
  assert.ok(readTurns(days, { from: "a1", to: "2026/12/01" }, 1000).startsWith("### 2026/11/30 (Mon)\nassistant [a1]"));
  assert.ok(readTurns(days, { from: "2026/11/01", to: "2026/11/29" }, 1000).includes("[q0]"));
  assert.match(readTurns(days, { from: "2026/12/05" }, 1000), /^No turns from 2026\/12\/05 to now/);
  assert.match(readTurns(days, { from: "nope", to: "" }, 1000), /^No turn nope/);
  // Turns with a log time use it over the label.
  const timed: Session[] = [{ id: "t", date: "2026/12/01 (Tue)", turns: [
    { role: "user", content: "early", id: "e", at: new Date(2026, 11, 1, 8, 0).toISOString() },
    { role: "user", content: "late", id: "l", at: new Date(2026, 11, 1, 20, 0).toISOString() },
  ] }];
  const evening = readTurns(timed, { from: "2026/12/01 6pm", to: "" }, 1000);
  assert.ok(evening.includes("late") && !evening.includes("early"), evening);
  // rangeOf: empty ends read unless a query asks for a search.
  assert.deepEqual(rangeOf({ from: "", to: "" }), { around: undefined, before: undefined, after: undefined, from: "", to: undefined });
  assert.deepEqual(rangeOf({ to: "2026/12/01" }), { around: undefined, before: undefined, after: undefined, from: "", to: "2026/12/01" });
  assert.equal(rangeOf({ query: "fruit", from: "", to: "" }), undefined);
  assert.equal(whenOf("2026/12/01 14:30Z"), Date.UTC(2026, 11, 1, 14, 30));
  assert.equal(whenOf("t1abc"), undefined);
});

test("a read takes a turn's tag or its whole ID, and a tag two turns share asks for the whole ID", () => {
  const byTag = readTurns(history, { around: tag(log[4]!.id), before: 0, after: 0 }, searchBudget(profile));
  assert.equal(byTag, readTurns(history, { around: log[4]!.id, before: 0, after: 0 }, searchBudget(profile)));
  const twins: Session[] = [{ id: "s", date: "2026/11/01", turns: [{ role: "user", content: "one", id: "20261101-100000000-same" }, { role: "assistant", content: "two", id: "20261101-100005000-same" }] }];
  assert.match(readTurns(twins, { around: "same" }, 1000), /^Turn same names 2 turns: 20261101-100000000-same \(2026\/11\/01\), 20261101-100005000-same/);
  assert.match(readTurns(twins, { around: "20261101-100005000-same", before: 0, after: 0 }, 1000), /assistant \[same\]: two/);
});
