import assert from "node:assert/strict";
import test from "node:test";
import { searchUnits } from "../src/packet.ts";
import { segmentKey, splitIntoSegments, splitTurn } from "../src/segments.ts";
import { contentWords, estimateTokens } from "../src/text.ts";
import type { Session } from "../src/chat.ts";

const session: Session = {
  id: "s1",
  turns: [
    { role: "user", content: "What should I pack for a hiking trip to Patagonia?" },
    { role: "assistant", content: "Certainly! Here are some tips for your trip.\n1.\nPack a waterproof jacket for Patagonia wind.\nBring trekking poles.\nI hope this helps! Happy hiking!" },
  ],
};
const seg = splitIntoSegments(session, 400)[0]!;
const key = (mode: string) => contentWords(segmentKey(session, seg, mode, (t) => contentWords(t)));

test("no denoise indexes the turns as they are", () => {
  assert.equal(segmentKey(session, seg, "", (t) => contentWords(t)), session.turns.map((t) => t.content).join("\n"));
});

test("boilerplate drops stock assistant sentences and list numbers, keeps content and the user turn", () => {
  const words = key("boilerplate");
  for (const w of ["certainly", "tip", "hope", "1"]) assert.ok(!words.includes(w), w);
  for (const w of ["patagonia", "waterproof", "trekk", "pole", "hik"]) assert.ok(words.includes(w), w);
});

test("overlap keeps assistant sentences sharing a word with the user turn before them", () => {
  const assistant = contentWords(segmentKey({ ...session, turns: session.turns }, { ...seg, start: 1, turns: [session.turns[1]!] }, "overlap", (t) => contentWords(t)));
  assert.ok(assistant.includes("waterproof"), "the Patagonia sentence stays");
  assert.ok(!assistant.includes("pole"), "the sentence with no shared word goes");
});

test("head keeps the first N content words of each assistant turn", () => {
  const words = key("head:3");
  assert.deepEqual(words.slice(-3), ["certainly", "tip", "trip"]);
});

test("gate keys score the denoised text but leave the ranking alone", () => {
  const chat = (id: string, user: string, assistant: string): Session => ({ id, turns: [{ role: "user", content: user }, { role: "assistant", content: assistant }] });
  const history = [
    chat("a", "My sister moved to Lisbon last spring.", "That's a lovely change! I hope these tips help you visit Lisbon."),
    chat("b", "Which bike should I buy for commuting?", "Certainly! Here are some tips for choosing a commuting bike."),
    chat("c", "What tips do you have for sourdough?", "Feed the starter daily and keep it warm."),
  ];
  const run = (gateKey: string) => searchUnits(history, "tips for Lisbon", 400, undefined, 0, "suffix", gateKey).hits;
  const plain = run("");
  const gated = run("boilerplate+fulllen");
  assert.deepEqual(gated.map((h) => h.hit.item.sessionId), plain.map((h) => h.hit.item.sessionId), "same ranking");
  const score = (hits: typeof plain, id: string) => hits.find((h) => h.hit.item.sessionId === id)!.score;
  // b's only match is "tips" in a stock opener, so the gate stops seeing it; c's "tips" is in the user's own words.
  assert.ok(score(plain, "b") > 0);
  assert.equal(score(gated, "b"), 0);
  assert.ok(score(gated, "c") > 0);
});

test("entry i of a unit is always turn start + i, when pieces of one long turn share a unit", () => {
  const long: Session = {
    id: "s",
    turns: [{ role: "user", content: `${"A sentence of the paste. ".repeat(70)}\n\nIts last paragraph.` }, { role: "assistant", content: "Short reply." }, { role: "user", content: "And this?" }],
  };
  const segs = splitIntoSegments(long, 400);
  assert.ok(segs.some((s) => s.start === 0 && s.end === 2), "the long turn's last pieces and the turns after it share a unit");
  for (const s of segs) {
    assert.equal(s.turns.length, s.end - s.start + 1);
    s.turns.forEach((t, i) => assert.equal(t.role, long.turns[s.start + i]!.role));
  }
  // An unspaced text is cut under the cap too, with nothing lost.
  const text = "私の猫の名前はミケです".repeat(200);
  const pieces = splitTurn(text, 400);
  assert.equal(pieces.join(""), text);
  for (const p of pieces) assert.ok(estimateTokens(p) <= 400);
});
