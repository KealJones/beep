import assert from "node:assert/strict";
import test from "node:test";
import { labelTopics } from "../src/labels.ts";

// A fake embedder with one axis per subject: a text points along each subject as often as it names its words.
const AXES = [/tilde|gpu|kernel/g, /garden|tomato|soil/g, /dash|school|homework/g];
const embed = (text: string) => {
  const v = new Float32Array(AXES.map((re) => text.toLowerCase().match(re)?.length ?? 0));
  const n = Math.hypot(...v) || 1;
  return v.map((x) => x / n);
};
const user = (content: string) => ({ role: "user" as const, content });
const reply = { role: "assistant" as const, content: "Sure thing about the tilde garden homework." };

test("turns about the same thing share a topic, new subjects start new ones, and topics are named by their words", () => {
  const history = [
    { id: "a", turns: [user("The tilde kernel crashed the gpu again"), reply, user("My garden tomato plants need better soil")] },
    { id: "b", turns: [user("Tilde kernel rewrite ran faster on the gpu")] },
  ];
  const { of, topics } = labelTopics(history, embed);
  assert.deepEqual(of.get("a#0"), of.get("b#0"));
  assert.notDeepEqual(of.get("a#0"), of.get("a#2"));
  assert.equal(of.has("a#1"), false, "assistant turns aren't labeled");
  assert.equal(topics.length, 2);
  assert.deepEqual(topics[0]!.turns, [{ sessionId: "a", turn: 0 }, { sessionId: "b", turn: 0 }], "most recently active first");
  assert.ok(topics[0]!.words.includes("kernel") && !topics[0]!.words.includes("the"));
});

test("a turn whose other sentence is about a known topic carries both labels", () => {
  const history = [
    { id: "a", turns: [user("The tilde kernel crashed the gpu again"), user("Dash came home from school with homework")] },
    { id: "b", turns: [user("Dash has school homework due Friday, and the homework is long. Also the tilde kernel crashed.")] },
  ];
  const { of } = labelTopics(history, embed);
  assert.deepEqual(of.get("b#0"), [1, 0]);
});

test("a short reply keeps the topic of the turn before it, but only within its session", () => {
  const history = [
    { id: "a", turns: [user("My garden tomato plants need better soil"), reply, user("yeah go")] },
    { id: "b", turns: [user("ok")] },
  ];
  const { of, topics } = labelTopics(history, embed);
  assert.deepEqual(of.get("a#2"), of.get("a#0"));
  assert.equal(of.has("b#0"), false);
  assert.equal(topics[0]!.turns.length, 2);
});

test("the same history always sorts the same way", () => {
  const history = [{ id: "a", turns: [user("Dash school homework tonight"), user("garden soil for the tomato bed")] }];
  assert.deepEqual([...labelTopics(history, embed).of], [...labelTopics(history, embed).of]);
});
