// Habits: reactions the look-back notes, tallied by code, and what of them reaches the packet.
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildPacket, habitsOf, HABITS, lookBackNotes, lookBackRequest, PROFILES, type Note, type Session } from "../src/index.ts";

const chat = (n: number): Session => ({
  id: `s${n}`,
  date: `2026-12-0${n}`,
  turns: [
    { role: "user", content: "fix the login bug" },
    { role: "assistant", content: `Fixed. ${"detail ".repeat(300)}Want me to refactor the module too?` },
    { role: "user", content: "no, too much diff" },
    { role: "assistant", content: "Left it." },
  ],
});
const call = (input: Record<string, unknown>) => ({ type: "tool_use", name: "reaction", input });
const no = { kind: "unasked refactors", answer: "no", why: "too much diff", why_from: "said" };
/** The notes from one look-back per chat, each told what came before. */
const over = (chats: number, calls: (n: number) => Record<string, unknown>[]): Note[] => {
  const notes: Note[] = [];
  for (let n = 1; n <= chats; n++) notes.push(...lookBackNotes(calls(n).map(call), chat(n), notes));
  return notes;
};
const packet = (notes: Note[], history = [1, 2, 3, 4].map(chat), profile = PROFILES.claude) => buildPacket({ history, message: "write me a haiku about rain", profile, notes }).text;

test("three chats that agree make a habit, in the packet with the user's reason; two don't, however often each says it", () => {
  assert.ok(!packet(over(2, () => [no, no, { ...no, kind: "Unasked Refactors" }])).includes(HABITS));
  const text = packet(over(3, () => [no]));
  assert.ok(text.includes(`${HABITS}\n- unasked refactors: usually no (3 of 3). Why: too much diff`), text);
  assert.ok(!packet(over(3, () => [no]), undefined, PROFILES.smallLocal as never).includes(HABITS));
});

test("ignored stays apart from no, and a mixed kind is no habit", () => {
  const ignored = over(3, () => [{ kind: "closing check-ins", answer: "ignored" }]);
  assert.match(packet(ignored), /closing check-ins: usually ignored \(3 of 3\)$/m);
  const mixed = over(4, (n) => [{ kind: "closing check-ins", answer: n % 2 ? "ignored" : "no" }]);
  assert.equal(habitsOf(mixed)[0]!.usual, undefined);
  assert.ok(!packet(mixed).includes(HABITS));
});

test("a reason not marked as said is a guess, and the user's own reason beats a newer guess", () => {
  const guess = { kind: "unasked refactors", answer: "no", why: "in a hurry" };
  assert.deepEqual(habitsOf(over(3, () => [guess]))[0]!.why, { text: "in a hurry", guess: true });
  assert.deepEqual(habitsOf(over(3, (n) => [n === 1 ? no : guess]))[0]!.why, { text: "too much diff", guess: false });
});

test("a habit changes with the newest reactions, and a deleted chat stops counting", () => {
  const notes = over(9, (n) => [{ ...no, answer: n <= 3 ? "no" : "yes" }]);
  assert.equal(habitsOf(notes)[0]!.usual, "yes" as string);
  assert.ok(!packet(over(3, () => [no]), [chat(1), chat(2)]).includes(HABITS));
});

test("the look-back sees a long reply's closing offer, the reply before its stretch, and the kinds in use, but not as saved notes", () => {
  const known = over(1, () => [no]);
  const body = lookBackRequest(chat(2), known, { start: 2, end: 3 }).messages[0]!.content;
  assert.match(body, /Want me to refactor the module too\?\n\nuser: no, too much diff/);
  assert.match(body, /<reaction_kinds>\n- unasked refactors\n<\/reaction_kinds>/);
  assert.match(body, /<saved_notes>\n\(none\)/);
  assert.deepEqual(lookBackNotes([call({ kind: "x", answer: "maybe" }), call({ answer: "no" })], chat(1), []), []);
});
