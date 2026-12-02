import { test } from "node:test";
import assert from "node:assert/strict";
import { INTENT_WEIGHTS, INTENTS, intentCues, readWith, sentencesFor } from "../src/index.ts";
import { clausesOf, closeWords } from "../src/about.ts";

test("the shipped intent weights fit the embedder and the labels", () => {
  assert.deepEqual([...INTENT_WEIGHTS.labels], [...INTENTS]);
  assert.equal(INTENT_WEIGHTS.embedModel, "potion-base-8M");
  assert.equal(INTENT_WEIGHTS.w.length, INTENTS.length);
  // potion-base-8M vectors are 256 wide, then the cues.
  for (const row of INTENT_WEIGHTS.w) assert.equal(row.length, 256 + intentCues("x").length);
});

test("readWith picks the label with the highest probability", () => {
  const model = { embedModel: "t", labels: INTENTS, w: INTENTS.map((l) => [l === "fact" ? 3 : 0]), b: INTENTS.map(() => 0) };
  const r = readWith(model, [1]);
  assert.equal(r.label, "fact");
  assert.ok(Math.abs(Object.values(r.probs).reduce((a, p) => a + p, 0) - 1) < 1e-9);
});

test("cues see who a sentence is about, a question and a negation", () => {
  assert.deepEqual(intentCues("I have a brother").slice(0, 4), [1, 0, 0, 0]);
  assert.deepEqual(intentCues("do you have a brother?").slice(0, 4), [0, 1, 1, 0]);
  assert.equal(intentCues("I don't eat meat anymore")[3], 1);
});

test("a sentence is read whole and clause by clause", () => {
  assert.deepEqual(sentencesFor("ok so. I have a brother! he's 30\nwe live in Tempe"), ["ok so.", "I have a brother!", "he's 30", "we live in Tempe"]);
  const parts = clausesOf("Oh, and I should mention that I have a brother, which might be influencing my social circle");
  assert.ok(parts.includes("I have a brother"));
  assert.ok(parts.includes("might be influencing my social circle"));
  assert.equal(parts[0], "Oh, and I should mention that I have a brother, which might be influencing my social circle");
});

test("close words come from the index vocabulary, by cosine over the floor", () => {
  const vec: Record<string, number[]> = { sibling: [1, 0], sister: [0.9, 0.44], brother: [0.95, 0.31], taco: [0, 1] };
  const embed = (t: string) => new Float32Array(vec[t] ?? [0, 0]);
  const near = closeWords(["sibling"], ["sister", "brother", "taco", "sibling"], embed, { floor: 0.6, k: 5 });
  assert.deepEqual([...near.keys()].sort(), ["brother", "sister"]);
  assert.equal(closeWords(["sibling"], ["sister", "brother"], embed, { floor: 0.6, k: 1 }).size, 1);
});
