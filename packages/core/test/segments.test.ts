import assert from "node:assert/strict";
import test from "node:test";
import { searchUnits } from "../src/packet.ts";
import { gistKeeps, gistView, segmentKey, splitIntoSegments } from "../src/segments.ts";
import { contentWords } from "../src/text.ts";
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
  // b's only match is "tips" in a stock opener: the denoised key drops it.
  assert.ok(score(plain, "b") > 0);
  assert.equal(score(gated, "b"), 0);
  assert.ok(score(gated, "c") > 0);
});

test("a reply counts piece by piece: one matching sentence ranks like the user's own words", () => {
  const chat = (id: string, user: string, assistant: string): Session => ({ id, turns: [{ role: "user", content: user }, { role: "assistant", content: assistant }] });
  const filler = "The weather was fine and nothing else happened that day at all. ".repeat(30);
  const history = [
    chat("a", "ok", `${filler}The deploy key lives in the vault under ops.`),
    chat("b", "what about lunch", "Tacos sound good."),
  ];
  const hits = searchUnits(history, "where is the deploy key", 4000).hits;
  assert.equal(hits[0]!.hit.item.sessionId, "a");
});

test("exchangeCap keeps a user turn with its whole reply, closing units only before a user turn", () => {
  const long = Array.from({ length: 40 }, (_, i) => `Paragraph ${i} about the trip plan and gear.`).join("\n\n");
  const s: Session = { id: "x", turns: [{ role: "user", content: "Plan my trip?" }, { role: "assistant", content: long }, { role: "user", content: "Thanks, and food?" }] };
  assert.ok(splitIntoSegments(s, 100).length > 2, "by size the reply splits");
  const units = splitIntoSegments(s, 100, 2000);
  assert.deepEqual(units.map((u) => [u.start, u.end]), [[0, 1], [2, 2]]);
});

test("gistView shows an exchange's gist in place of its turns, keeps indices, and leaves exchanges from upTo on raw", () => {
  const s: Session = { id: "g", turns: [
    { role: "user", content: "can u remind me what we picked", gist: "- User picked the blue sofa." },
    { role: "assistant", content: "You picked the blue one." },
    { role: "user", content: "cool", gist: "- User said cool." },
    { role: "assistant", content: "Great!" },
  ] };
  const v = gistView(s, 2, "show");
  assert.deepEqual(v.turns.map((t) => t.content), ["- User picked the blue sofa.", "", "cool", "Great!"]);
  assert.equal(gistView(s, undefined, "show").turns[2]!.content, "- User said cool.");
  assert.ok(gistView(s).turns.every((t) => !t.gist), "no mode: raw turns, gists dropped");
  assert.equal(gistView(s, undefined, "key"), s);
  assert.equal(splitIntoSegments(s, 1000)[0]!.turns[0]!.gist, "- User picked the blue sofa.", "units keep the notes so search can use them");
});

test("gistKeeps needs every number, link, quote and mid-sentence name", () => {
  const text = 'User: the cabin is $1,140 for Nov 3, see https://x.co/a and Maya said "bring snacks"';
  assert.ok(gistKeeps(text, '- User says the cabin costs $1140 for Nov 3 (https://x.co/a); Maya said "bring snacks".'));
  assert.ok(!gistKeeps(text, "- User says the cabin is pricey; Maya wants snacks."));
});
