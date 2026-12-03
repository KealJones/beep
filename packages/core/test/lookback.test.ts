// The look-back's pieces: which sessions are ready, the request it sends, and the notes it reads off the reply.
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildPacket, lookBackNotes, lookBackRequest, lookBackStretches, PROFILES, RULE_CUE, sessionsToLookBack, type Session } from "../src/index.ts";

const session = (id: string, at: string, user = "I prefer short editing bursts"): Session => ({
  id,
  date: at.slice(0, 10),
  turns: [
    { role: "user", content: user, at },
    { role: "assistant", content: "Got it. ".repeat(200), at },
  ],
});

test("a session waits for its look-back once a later one started or it has gone quiet", () => {
  const history = [session("a", "2026-04-01T10:00:00Z"), session("b", "2026-04-02T10:00:00Z"), session("c", "2026-04-03T10:00:00Z")];
  const ids = (now: string, done: string[] = []) => sessionsToLookBack(history, (s) => done.includes(s.id), new Date(now), 60 * 60_000).map((s) => s.id);
  assert.deepEqual(ids("2026-04-03T10:30:00Z"), ["a", "b"]);
  assert.deepEqual(ids("2026-04-03T11:30:00Z"), ["a", "b", "c"]);
  assert.deepEqual(ids("2026-04-03T11:30:00Z", ["a", "c"]), ["b"]);
  // A side thread, or a session with no user turn, has nothing to look back on.
  assert.deepEqual(sessionsToLookBack([{ ...session("t", "2026-04-01T10:00:00Z"), sideThread: true }, { id: "x", turns: [] }], () => false, new Date("2026-05-01"), 0), []);
});

test("the request carries the user's turns whole, the assistant's cut short, and the saved notes", () => {
  const body = lookBackRequest(session("a", "2026-04-01T10:00:00Z"), [{ topic: "coffee", value: "oat flat white", cue: "remembered", from: { sessionId: "z", turn: 0 } }]);
  const text = body.messages[0]!.content;
  assert.equal(body.tools[0]!.name, "remember");
  assert.match(text, /user: I prefer short editing bursts/);
  assert.match(text, /- coffee: oat flat white/);
  assert.ok(text.length < 1000, "the long assistant turn is cut");
});

test("the notes come from the reply's remember calls, tied to the session's last user turn, without repeats", () => {
  const s = session("a", "2026-04-01T10:00:00Z");
  const known = [{ topic: "coffee", value: "oat flat white", cue: "remembered", from: { sessionId: "z", turn: 0 } }];
  const notes = lookBackNotes(
    [
      { type: "text" },
      { type: "tool_use", name: "remember", input: { topic: "editing", value: "short bursts" } },
      { type: "tool_use", name: "remember", input: { topic: "editing", value: "short bursts" } },
      { type: "tool_use", name: "remember", input: { topic: "coffee", value: "oat flat white" } },
      { type: "tool_use", name: "remember", input: { topic: "missing value" } },
      { type: "tool_use", name: "search_history", input: { query: "x" } },
    ],
    s,
    known,
  );
  assert.deepEqual(notes.map((n) => [n.topic, n.value, n.from.sessionId, n.from.turn, n.date]), [["editing", "short bursts", "a", 0, "2026-04-01"]]);
});

test("standing rules the word cues miss come back as rules, word for word, once", () => {
  const s = session("a", "2026-04-01T10:00:00Z", 'remember to always start every sentence with "righto". can you always run `npm format` before you build?');
  const body = lookBackRequest(s, []);
  assert.deepEqual(body.tools.map((t) => t.name), ["remember", "standing_rule"]);
  assert.match(body.system, /righto/);
  const rules = [
    { type: "tool_use", name: "standing_rule", input: { rule: 'remember to always start every sentence with "righto"' } },
    { type: "tool_use", name: "standing_rule", input: { rule: "can you always run `npm format` before you build?" } },
    { type: "tool_use", name: "standing_rule", input: { rule: "can you always run `npm format` before you build?" } },
    { type: "tool_use", name: "standing_rule", input: {} },
  ];
  const notes = lookBackNotes(rules, s, []);
  assert.deepEqual(notes.map((n) => [n.cue, n.value]), [
    [RULE_CUE, 'remember to always start every sentence with "righto"'],
    [RULE_CUE, "can you always run `npm format` before you build?"],
  ]);
  // Saved before: the next look-back is told, and doesn't add it again.
  assert.match(lookBackRequest(s, notes).messages[0]!.content, /- rule: "can you always run `npm format` before you build\?"/);
  assert.deepEqual(lookBackNotes(rules, s, notes), []);
});

test("a look-back rule is pinned in every packet, like an \"always\" the words caught, and can be muted", () => {
  const history = [session("a", "2026-04-01T10:00:00Z", "can you always run `npm format` before you build?"), session("b", "2026-04-02T10:00:00Z", "thanks")];
  const rule = { topic: "standing rule", value: "can you always run `npm format` before you build?", cue: RULE_CUE, from: { sessionId: "a", turn: 0 } };
  const on = buildPacket({ history, message: "write me a haiku about rain", profile: PROFILES.claude, notes: [rule] });
  assert.match(on.text, /Standing rules[\s\S]*npm format/);
  assert.deepEqual(on.rules, [rule.value]);
  assert.doesNotMatch(buildPacket({ history, message: "write me a haiku about rain", profile: PROFILES.claude, notes: [rule], mutedRules: [rule.value] }).text, /npm format/);
});

test("a long session is read in stretches that end on a reply, each tying its notes to its own last user turn", () => {
  const turns = Array.from({ length: 8 }, (_, i) => ({ role: (i % 2 ? "assistant" : "user") as "user" | "assistant", content: `${"x".repeat(500)} ${i}` }));
  const session: Session = { id: "s1", date: "2024-03-01", turns };
  const stretches = lookBackStretches(session, 1000);
  assert.deepEqual(stretches, [{ start: 0, end: 1 }, { start: 2, end: 3 }, { start: 4, end: 5 }, { start: 6, end: 7 }]);
  assert.deepEqual(lookBackStretches(session), [{ start: 0, end: 7 }]);
  const body = lookBackRequest(session, [], stretches[1]);
  assert.match(body.messages[0]!.content, / 2\b/);
  assert.doesNotMatch(body.messages[0]!.content, / 0\n/);
  const [note] = lookBackNotes([{ type: "tool_use", name: "remember", input: { topic: "editing", value: "short bursts" } }], session, [], stretches[1]);
  assert.equal(note?.from?.turn, 2);
});
