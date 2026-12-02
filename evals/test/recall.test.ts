// Packet recall counts evidence turns whose whole text landed in the packet.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Session } from "@beep/core";
import type { Question } from "../src/longmemeval.ts";
import { messagePrompt, PROFILES } from "@beep/core";
import { packetRecall, readableRecall, sentRecall } from "../src/recall.ts";

const chat = (id: string, contents: string[]): Session => ({ id, turns: contents.map((content, i) => ({ role: i % 2 ? ("assistant" as const) : ("user" as const), content })) });
const s1 = chat("chat-1", ["hi", "hello", "what's new?", "not much", "my sister is moving to Denver", "Exciting!"]);
const s2 = chat("chat-2", ["she starts her new job on June 3", "Good luck to her."]);
const q = { sessions: [s1, s2], evidence: { sessions: ["chat-1", "chat-2"], turns: ["chat-1#4", "chat-2#0"] } } as unknown as Question;
const render = (s: Session, start: number, end: number) => s.turns.slice(start, end + 1).map((t) => `${t.role}: ${t.content}`).join("\n");
const packet = (parts: [Session, number, number][]) => ({
  segments: parts.map(([s, start, end]) => ({ sessionId: s.id, start, end, confidence: 1, why: "" })),
  text: parts.map(([s, start, end]) => render(s, start, end)).join("\n"),
});

test("all evidence inside the packet is complete recall", () => {
  assert.deepEqual(packetRecall(q, packet([[s1, 2, 5], [s2, 0, 1]]), 400), { sessionRecall: 1, turnRecall: 1, complete: true, turnRecallWithPointers: 1, completeWithPointers: true });
});

test("the right chat but the wrong part of it finds the chat, not the turn", () => {
  const r = packetRecall(q, packet([[s1, 0, 3], [s2, 0, 0]]), 400);
  assert.equal(r.sessionRecall, 1);
  assert.equal(r.turnRecall, 0.5);
  assert.equal(r.complete, false);
});

test("an empty packet finds nothing", () => {
  assert.deepEqual(packetRecall(q, { segments: [], text: "" }, 400), { sessionRecall: 0, turnRecall: 0, complete: false, turnRecallWithPointers: 0, completeWithPointers: false });
});

test("a long turn counts only when every piece of it made it in, not just the piece that matched", () => {
  const long = chat("chat-1", [`${"Some background on the move. ".repeat(60)}\n\nThe new address is 41 Larimer Street.`, "Noted."]);
  const lq = { sessions: [long], evidence: { sessions: ["chat-1"], turns: ["chat-1#0"] } } as unknown as Question;
  const firstPiece = { segments: [{ sessionId: "chat-1", start: 0, end: 0, confidence: 1, why: "" }], text: `user: ${"Some background on the move. ".repeat(60)}` };
  assert.equal(packetRecall(lq, firstPiece, 400).turnRecall, 0, "the address sat in the piece that was left out");
  assert.equal(packetRecall(lq, { ...firstPiece, text: `${firstPiece.text}\n\nuser: The new address is 41 Larimer Street.` }, 400).turnRecall, 1);
});

test("a turn the packet blanked out isn't recalled, even though its place is covered", () => {
  const blanked = { segments: [{ sessionId: "chat-1", start: 4, end: 5, confidence: 1, why: "" }], text: "user: [an answer the user rejected, left out]\nassistant: Exciting!" };
  assert.equal(packetRecall(q, blanked, 400).turnRecall, 0);
});

test("a pointer to an evidence turn counts as found, needs a read, and only in the pointer columns (P15)", () => {
  const p = { ...packet([[s2, 0, 1]]), pointers: [{ sessionId: "chat-1", start: 4, end: 5, confidence: 0.5, why: "", query: "sister denver" }] };
  const r = packetRecall(q, p, 400);
  assert.equal(r.turnRecall, 0.5, "the pointed-at turn isn't in the packet");
  assert.equal(r.complete, false);
  assert.equal(r.turnRecallWithPointers, 1);
  assert.equal(r.completeWithPointers, true);
});

test("readable recall: a pointer counts only if its query opens its unit through the search and the pointers fit the search rounds (P15)", () => {
  const profile = { segmentTokens: 400, maxToolRounds: 1 };
  // A stand-in search_history: "sister denver" brings back chat-1's unit, "June job luck" chat-2's.
  const unit = (sessionId: string, end: number) => ({ segments: [{ sessionId, start: 0, end, confidence: 1, why: "" }] });
  const search = (query: string) => (query.includes("sister") ? unit("chat-1", 5) : query.includes("June") ? unit("chat-2", 1) : { segments: [] });
  const pointer = (query: string, sessionId = "chat-1", start = 0, end = 5) => ({ sessionId, start, end, confidence: 0.5, why: "", query });
  const half = packet([[s2, 0, 1]]);
  assert.equal(readableRecall(q, { ...packet([[s1, 4, 5], [s2, 0, 1]]), pointers: [] }, profile, search), true, "all whole needs no search");
  assert.equal(readableRecall(q, { ...half, pointers: [pointer("sister denver")] }, profile, search), true);
  assert.equal(readableRecall(q, { ...half, pointers: [pointer("June job luck")] }, profile, search), false, "the query brings back the other chat");
  assert.equal(readableRecall(q, { ...half, pointers: [] }, profile, search), false, "no pointer to the missing turn");
  const none = { segments: [], text: "", pointers: [pointer("sister denver"), pointer("June job luck", "chat-2", 0, 1)] };
  assert.equal(readableRecall(q, none, profile, search), false, "two pointers, one search round");
  assert.equal(readableRecall(q, none, { ...profile, maxToolRounds: 2 }, search), true);
});

// Three chats, each holding one part of the answer. On small-local the old search_history sent its single best unit.
const filler = (i: number) => chat(`chat-f${i}`, [`Can you suggest a recipe for dinner number ${i} with lentils and rice?`, `Try a lentil curry with basmati rice. ${"Simmer gently and season to taste. ".repeat(8)}`]);
const wedding = [
  chat("chat-w0", ["My sister Maria picked the venue for her wedding: a vineyard in Sonoma.", "A vineyard sounds lovely for Maria's wedding."]),
  chat("chat-w1", ["Maria set her wedding date for October 14.", "October is a great month for a wedding."]),
  chat("chat-w2", ["Maria chose a blue dress for her wedding instead of white.", "Blue is a bold choice for a wedding dress."]),
];
const wq = {
  question: "Tell me the venue, date and dress Maria picked for her wedding",
  date: "2024/03/20 (Wed) 12:00",
  sessions: [...Array.from({ length: 12 }, (_, i) => filler(i)), ...wedding],
  evidence: { sessions: ["chat-w0", "chat-w1", "chat-w2"], turns: ["chat-w0#0", "chat-w1#0", "chat-w2#0"] },
} as unknown as Question;

test("recall in tools mode scores what's sent: the head plus the prefetched search_history call, and its tokens", () => {
  // Tools mode is an ablation now (the shipped profiles send the block), so turn it on.
  const profile = { ...PROFILES.smallLocal, packetAs: "tools" as const };
  const sent = messagePrompt({ system: "", history: wq.sessions, message: wq.question, profile });
  const r = sentRecall(wq, profile);
  assert.equal(r.tokens, sent.tokens, "tokens of what's sent, not of the block");
  assert.equal(r.complete, true, "every evidence turn came back in the prefetched call");
  for (const fact of ["Sonoma", "October 14", "blue dress"]) assert.match(sent.prefetched[0]!.result, new RegExp(fact));
  const block = { ...profile, packetAs: "block" as const };
  assert.equal(sentRecall(wq, block).tokens, messagePrompt({ system: "", history: wq.sessions, message: wq.question, profile: block }).tokens);
  assert.equal(sentRecall(wq, block).complete, true);
});
