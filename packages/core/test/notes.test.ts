// Interest notes (P31): explicit wording becomes a dated note, newest value wins, and notes only ride behind the gate.
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildPacket, messagePrompt, PROFILES, REMEMBERED, rememberNote, rememberResult, type Session } from "../src/index.ts";
import { extractNotes, groupNotes, notesFromTurn, renderGroup } from "../src/notes.ts";
import { NOTES } from "../src/packet.ts";
import { filler } from "./fixtures.ts";

const ref = { sessionId: "s", turn: 0 };

test("explicit interest wording becomes a note; passing remarks, questions and relative clauses don't", () => {
  const value = (said: string) => notesFromTurn(said, ref).map((n) => n.value);
  assert.deepEqual(value("I need more of my favorite BBQ sauce, Sweet Baby Ray's, for the ribs."), ["Sweet Baby Ray's"]);
  assert.deepEqual(value("ok so I'm currently obsessed with Kansas City Masterpiece BBQ sauce on my ribs"), ["Kansas City Masterpiece BBQ sauce on my ribs"]);
  assert.deepEqual(value("I've been really into Latin music lately, especially salsa."), ["Latin music"]);
  assert.deepEqual(value("I switched to oat milk last month."), ["oat milk last month"]);
  for (const said of ["I had sushi today.", "Do you think I'm into jazz?", "I'm looking into flights.", "I'm selling some CDs I no longer listen to.", "I prefer not to say."])
    assert.deepEqual(value(said), [], said);
});

test("health and other special categories stay out of automatic notes", () => {
  assert.deepEqual(notesFromTurn("I switched to my new meds last week.", ref), []);
});

test("a later note on the same topic supersedes the earlier one, which stays as history", () => {
  const history: Session[] = [
    { id: "a", date: "2023/04/16 (Sun) 02:28", turns: [{ role: "user", content: "Stocking up on my favorite BBQ sauce, Sweet Baby Ray's." }] },
    { id: "b", date: "2023/06/30 (Fri) 05:15", turns: [{ role: "user", content: "I'm currently obsessed with Kansas City Masterpiece BBQ sauce." }] },
  ];
  const [group, ...rest] = groupNotes(extractNotes(history));
  assert.equal(rest.length, 0);
  assert.equal(
    renderGroup(group!),
    "- BBQ sauce: Kansas City Masterpiece BBQ sauce (obsessed with, 2023/06/30); earlier: Sweet Baby Ray's (favorite, 2023/04/16)",
  );
});

test("a matching note rides in before retrieved history; an off-topic message gets no notes", () => {
  const history: Session[] = [...filler, { id: "bbq", date: "2023/06/30 (Fri) 05:15", turns: [{ role: "user", content: "I'm currently obsessed with Kansas City Masterpiece BBQ sauce on my ribs." }, { role: "assistant", content: "Nice pick." }] }];
  const hit = buildPacket({ history, message: "what BBQ sauce am I obsessed with lately?", profile: PROFILES.claude });
  assert.equal(hit.notes.length, 1);
  assert.ok(hit.text.indexOf(NOTES) < hit.text.indexOf("Retrieved history"));
  assert.match(hit.text, /Kansas City Masterpiece BBQ sauce on my ribs \(obsessed with, 2023\/06\/30, \[[^\]]+\]\)/);
  for (const message of ["what's the capital of Mongolia?", "obsessed!"]) {
    const off = buildPacket({ history, message, profile: PROFILES.claude });
    assert.equal(off.notes.length, 0, message);
    assert.doesNotMatch(off.text, /Notes on what/);
  }
});

test("the remember tool's call becomes a note in the same shape, tied to its turn; an empty call saves nothing", () => {
  const from = { sessionId: "d", turn: 4 };
  assert.deepEqual(rememberNote({ topic: "  coffee\norder ", value: "oat milk flat white" }, from, "2026/11/30 (Mon)"), {
    topic: "coffee order",
    value: "oat milk flat white",
    cue: REMEMBERED,
    date: "2026/11/30",
    from,
  });
  assert.equal(rememberNote({ topic: "coffee", value: " " }, from), undefined);
  assert.equal(rememberNote({ topic: 3, value: "x" }, from), undefined);
  assert.deepEqual(rememberResult({ topic: "coffee order", value: "oat milk flat white" }), { output: "Saved: coffee order: oat milk flat white", isError: false });
  assert.equal(rememberResult({}).isError, true);
});

const coffee: Session[] = [
  ...filler,
  { id: "c1", date: "2026/03/20 (Fri) 09:00", turns: [{ role: "user", content: "My favorite coffee order is a black drip coffee, nothing fancy." }, { role: "assistant", content: "Classic." }] },
  { id: "c2", date: "2026/04/02 (Thu) 09:00", turns: [{ role: "user", content: "Remember that my coffee order now is an oat milk flat white." }, { role: "assistant", content: "Got it." }] },
];
const saved = rememberNote({ topic: "coffee order", value: "oat milk flat white" }, { sessionId: "c2", turn: 0 }, "2026/04/02 (Thu) 09:00")!;

test("a remembered note rides in the notes section like a rule note, and the newest value wins whichever path saved it", () => {
  const packet = buildPacket({ history: coffee, message: "what's my coffee order?", profile: PROFILES.claude, notes: [saved] });
  assert.ok(packet.text.includes(NOTES));
  assert.match(packet.text, /- coffee order: oat milk flat white \(remembered, 2026\/04\/02, \[[^\]]+\]\); earlier: black drip coffee \(favorite, 2026\/03\/20, \[[^\]]+\]\)/);
  // Left out (removed in the app), it's gone and the rule note is the newest again.
  const without = buildPacket({ history: coffee, message: "what's my coffee order?", profile: PROFILES.claude });
  assert.doesNotMatch(without.text, /oat milk flat white \(remembered/);
  assert.match(without.text, /black drip coffee \(favorite, 2026\/03\/20, \[[^\]]+\]\)/);
});

test("saved notes are ordered by their turn, not by when they were passed in, and one riding along raw stays out", () => {
  const older = rememberNote({ topic: "coffee order", value: "cold brew" }, { sessionId: "c1", turn: 0 }, "2026/03/20 (Fri) 09:00")!;
  const [group] = groupNotes(extractNotes(coffee, undefined, [saved, older]).filter((n) => n.topic.includes("coffee")));
  assert.deepEqual(group!.notes.map((n) => n.value), ["oat milk flat white", "cold brew", "black drip coffee"]);
  // Two raw turns, so the note's own message rides along (every shipped profile sends only the last reply raw).
  const recent = buildPacket({ history: coffee, message: "what's my coffee order?", profile: { ...PROFILES.claude, rawTurns: 2 }, currentSessionId: "c2", notes: [saved] });
  assert.doesNotMatch(recent.text, /\(remembered/);
});

test("a rule note the same turn's remembered note already covers is dropped, so a value isn't listed twice", () => {
  const history: Session[] = [{ id: "s", date: "2026/04/01", turns: [{ role: "user", content: "Remember this: my favorite color is green." }] }];
  const rule = extractNotes(history);
  assert.equal(rule.length, 1);
  const mine = rememberNote({ topic: "favorite color", value: "green" }, { sessionId: "s", turn: 0 }, "2026/04/01")!;
  assert.deepEqual(extractNotes(history, undefined, [mine]), [mine]);
});

test("messagePrompt hands saved notes to the packet, so the web chat and the evals send the same notes", () => {
  const { block } = messagePrompt({ system: "s", history: coffee, message: "what's my coffee order?", profile: PROFILES.claude, notes: [saved] });
  assert.match(block, /oat milk flat white \(remembered, 2026\/04\/02, \[[^\]]+\]\)/);
});

test("a remembered note on another topic doesn't drop the same turn's rule note, even with the same value", () => {
  const history: Session[] = [{ id: "s", date: "2026/04/01", turns: [{ role: "user", content: "My favorite color is green. Also remember my car is green." }] }];
  const car = rememberNote({ topic: "car", value: "green" }, { sessionId: "s", turn: 0 }, "2026/04/01")!;
  assert.deepEqual(extractNotes(history, undefined, [car]).map((n) => `${n.topic}: ${n.value}`), ["color: green", "car: green"]);
});

test("remember doesn't save a note the user already has", () => {
  const known = [rememberNote({ topic: "coffee order", value: "oat milk flat white" }, { sessionId: "a", turn: 1 }, "2026/11/01")!];
  assert.equal(rememberResult({ topic: "coffee order", value: "Oat milk flat-white" }, known).isError, true);
  assert.match(rememberResult({ topic: "my coffee order", value: "oat milk flat white" }, known).output, /Already noted/);
  assert.equal(rememberResult({ topic: "coffee order", value: "black, no sugar" }, known).isError, false);
  assert.equal(rememberResult({ topic: "dog", value: "Biscuit" }).isError, false);
  // Back to an older value, or the same value under another topic, still saves.
  const both = [...known, rememberNote({ topic: "coffee order", value: "black coffee" }, { sessionId: "a", turn: 3 }, "2026/11/20")!];
  assert.equal(rememberResult({ topic: "coffee order", value: "oat milk flat white" }, both).isError, false);
  assert.equal(rememberResult({ topic: "dog's name", value: "oat milk flat white" }, known).isError, false);
});

test("a long unbroken token (pasted base64) doesn't hang the interest notes", () => {
  const blob = "Y2JVSG81V2sxcmNHRlpWM1J5VFVaU1ZscEhSbE5XYlRrMldWVmtSMVl4U25KV2FrNVhVbXhh".repeat(25);
  const t = performance.now();
  notesFromTurn(`eq(feed.f_bookmark, "${blob}") is my favorite query`, { sessionId: "a", turn: 0 });
  assert.ok(performance.now() - t < 500);
  assert.equal(notesFromTurn("Sweet Baby Ray's is my favorite BBQ sauce", { sessionId: "a", turn: 0 })[0]?.value, "Sweet Baby Ray's");
});

test("a note whose topic has no usable words keeps to itself", () => {
  const note = (topic: string, value: string) => rememberNote({ topic, value }, ref)!;
  const saved = [note("me", "tall"), note("allergy", "peanuts"), note("car", "blue Civic"), note("猫", "ミケ"), note("job", "nurse"), note("Me", "left-handed")];
  assert.deepEqual(groupNotes(saved).map((g) => [g.topic, g.notes.map((n) => n.value)]), [["me", ["left-handed", "tall"]], ["allergy", ["peanuts"]], ["car", ["blue Civic"]], ["猫", ["ミケ"]], ["job", ["nurse"]]]);
});
