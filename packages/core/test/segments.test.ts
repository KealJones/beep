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

test("a search after a chat grows, is edited or loses something finds what a first search of it would", () => {
  const chat = (id: string, ...texts: string[]): Session => ({ id, date: "2026/03/02 (Mon) 09:00", turns: texts.map((content, i) => ({ role: i % 2 ? ("assistant" as const) : ("user" as const), content })) });
  const trip = chat("trip", "Plan my Lisbon trip", "Lisbon in May is warm.");
  const cat = chat("cat", "My cat hates Lisbon tiles", "Try a rug.", "And the tiles in the hall?", "Another rug.");
  const steps: { why: string; history: Session[]; current?: [string, number] }[] = [
    { why: "first", history: [trip, cat] },
    { why: "a new chat", history: [trip, cat, chat("rug", "Which rug for Lisbon tiles?", "A flat one.")] },
    { why: "a turn added", history: [{ ...trip, turns: [...trip.turns, { role: "user", content: "Lisbon trams too" }] }, cat] },
    { why: "a turn edited", history: [chat("trip", "Plan my Porto trip", "Lisbon in May is warm."), cat] },
    { why: "the roles changed", history: [{ ...trip, turns: trip.turns.map((t) => ({ ...t, role: "assistant" })) }, cat] },
    { why: "the date changed", history: [{ ...trip, date: "2026/04/02 (Thu) 09:00" }, cat] },
    { why: "a chat deleted", history: [cat] },
    { why: "the end riding along raw", history: [trip, cat], current: ["cat", 2] },
    { why: "all of it again", history: [trip, cat] },
    { why: "two the same", history: [cat, trip, structuredClone(trip)] },
    { why: "two the same, again", history: [cat, trip, structuredClone(trip)] },
  ];
  for (const gateKey of ["", "boilerplate+fulllen"]) {
    const run = (s: (typeof steps)[number]) => searchUnits(s.history, "lisbon tiles", 400, s.current?.[0], s.current?.[1] ?? 0, "suffix", gateKey);
    const forget = () => searchUnits([], "nothing", 400);
    const fresh = steps.map((s) => (forget(), JSON.stringify(run(s))));
    forget();
    steps.forEach((s, i) => assert.equal(JSON.stringify(run(s)), fresh[i], `${s.why}, gate key "${gateKey}"`));
  }
  // Added to and edited in place, the same objects as before.
  const live = structuredClone([trip, cat]);
  const found = () => searchUnits(live, "lisbon trams", 400).hits.map((h) => `${h.hit.item.sessionId}:${h.hit.matched.join("+")}`);
  found();
  live[0]!.turns.push({ role: "user", content: "Lisbon trams too" });
  assert.equal(found()[0], "trip:tram+lisbon");
  live[0]!.turns[2]!.content = "Never mind";
  assert.ok(!found().some((f) => f.includes("tram")));
});
