import assert from "node:assert/strict";
import { test } from "node:test";
import { dayName, topics } from "../src/topics.ts";

test("topics counts the user's words by stem and skips filler", () => {
  const history = [
    { id: "a", turns: [{ role: "user" as const, content: "My dog hates the vacuum. Dogs are weird." }, { role: "assistant" as const, content: "dog dog dog" }] },
    { id: "b", turns: [{ role: "user" as const, content: "The dog again, and the kitchen paint." }] },
  ];
  const t = topics(history);
  assert.deepEqual(t[0], { word: "dog", count: 3 });
  assert.ok(t.some((x) => x.word === "vacuum"));
  assert.ok(!t.some((x) => ["the", "are", "and", "my"].includes(x.word)));
});

test("dayName reads session ids as friendly days", () => {
  const now = new Date(2026, 10, 26, 15);
  assert.equal(dayName("2026/11/26 (Thu)", now), "Today");
  assert.equal(dayName("2026/11/25 (Wed)", now), "Yesterday");
  assert.equal(dayName("2026/11/20 (Fri)", now), "Fri, Nov 20");
  assert.equal(dayName("2025/12/31 (Wed)", now), "Wed, Dec 31, 2025");
});

test("topics shows the reply model's names once the embedder is loaded, with each topic's turns, skipping one-offs", () => {
  const embed = (t: string) => new Float32Array(/dog|vacuum/i.test(t) ? [1, 0] : [0, 1]);
  const user = (content: string, topics?: string[]) => ({ role: "user" as const, content, ...(topics && { topics }) });
  const history = [{ id: "a", turns: [user("My dog hates the vacuum cleaner.", ["dog vs vacuum"]), user("Kitchen paint colors look great.", ["kitchen paint"]), user("The dog hid from the vacuum again today.")] }];
  const t = topics(history, embed);
  assert.deepEqual(t, [{ word: "dog vs vacuum", count: 2, turns: [{ sessionId: "a", turn: 0 }, { sessionId: "a", turn: 2 }] }]);
});

test("before any reply has named a topic, topics falls back to word counts even with the embedder", () => {
  const embed = () => new Float32Array([1, 0]);
  const history = [{ id: "b", turns: [{ role: "user" as const, content: "Biscuit the dog, Biscuit again." }] }];
  assert.equal(topics(history, embed)[0]!.word, "biscuit");
});
