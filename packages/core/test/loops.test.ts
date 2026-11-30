// The open-loop lifecycle: an offer the user never answered comes back once at a natural break, then as a last call,
// then silence archives it; circling back to an archived one gets a "we dug into this" line, and "start fresh" hides it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildPacket, messagePrompt, PROFILES, trackLoops, type Session, type Turn } from "../src/index.ts";
import { filler } from "./fixtures.ts";

const profile = { ...PROFILES.claude, packetAs: "block" as const };
const u = (content: string): Turn => ({ role: "user", content });
const a = (content: string): Turn => ({ role: "assistant", content });
const day = (id: string, turns: Turn[]): Session => ({ id, date: id, turns });

const OFFER = "That's past the 7 days your lease allows. Want me to draft a short email to your landlord citing that clause?";
// The offer, then a topic jump that leaves it unanswered.
const d1 = day("2026/11/20 (Fri)", [u("my landlord still hasn't fixed the heater"), a(OFFER), u("ugh whatever, what's a good soup for tonight"), a("Try a white bean and kale soup.")]);
// Next day: the reply brings it back once.
const d2 = day("2026/11/21 (Sat)", [
  u("what should i get my mom for her birthday"),
  a("A nice scarf. Also, if you still want it, I can draft that email to your landlord about the clause."),
  u("cool, and a card?"),
  a("Sure, a handwritten one."),
]);
// The day after: the last call.
const d3 = day("2026/11/22 (Sun)", [
  u("how do i fix a squeaky door hinge"),
  a("WD-40 on the pin. Last time I'll bring it up: the landlord email draft citing the clause. If you don't say anything, I'll archive it."),
]);
const key = "2026/11/20 (Fri)#1/0";

test("an unanswered offer isn't brought up while the user moves on, only at the next break", () => {
  const { loops, due } = trackLoops([d1], "and how long do i simmer the beans", d1.id);
  assert.equal(loops.length, 1);
  assert.equal(loops[0]!.status, "open");
  assert.equal(loops[0]!.key, key);
  // Same session, same topic: no break, nothing due.
  assert.deepEqual([due.mention, due.lastCall], [[], []]);
  // A new session is a break: it comes back, gently.
  const next = buildPacket({ history: [...filler, d1], message: "what should i get my mom for her birthday", profile, currentSessionId: d2.id });
  assert.deepEqual(next.loops.mention.map((l) => l.key), [key]);
  assert.match(next.text, /never answered[\s\S]*draft a short email to your landlord[^\n]*\(2026\/11\/20 \(Fri\)\)/);
  assert.doesNotMatch(next.text, /last time/);
});

test("a topic change is a break too, but the offer the message is answering isn't due yet", () => {
  // The soup message changed topic right after the offer, so the offer wasn't due then.
  const before = trackLoops([d1], undefined).loops[0]!;
  assert.deepEqual(before.offered, []);
  // A later topic change in the same session brings it up.
  const { due } = trackLoops([d1], "random question, which plants survive phoenix summers", d1.id);
  assert.deepEqual(due.mention.map((l) => l.key), [key]);
});

test("it's brought up once per session, never on every turn", () => {
  const { loops, due } = trackLoops([d1, d2], "unrelated but what time does costco close on sundays", d2.id);
  assert.equal(loops[0]!.mentions.length, 1);
  assert.deepEqual(loops[0]!.mentions[0], { at: { sessionId: d2.id, turn: 1 }, date: d2.date, lastCall: false });
  assert.deepEqual([due.mention, due.lastCall], [[], []]);
});

test("after one unanswered mention, the next break is the last call", () => {
  const p = buildPacket({ history: [...filler, d1, d2], message: "how do i fix a squeaky door hinge", profile, currentSessionId: d3.id });
  assert.deepEqual(p.loops.lastCall.map((l) => l.key), [key]);
  assert.deepEqual(p.loops.mention, []);
  assert.match(p.text, /last time you'll bring them up, and if nothing's said they get archived[^\n]*\n- "Want me to draft/);
});

test("silence after the last call archives it; 'keep it' keeps it; the archive is never a delete", () => {
  const { loops } = trackLoops([d1, d2, d3], "thanks, what color should i paint the door", d3.id);
  assert.equal(loops[0]!.status, "archived");
  assert.deepEqual(loops[0]!.mentions.map((m) => m.lastCall), [false, true]);
  assert.deepEqual(loops[0]!.closedAt, { sessionId: d3.id, turn: 2 });
  const kept = trackLoops([d1, d2, d3], "thanks, what color should i paint the door", d3.id, { kept: [key] }).loops[0]!;
  assert.equal(kept.status, "open");
  assert.equal(kept.kept, true);
  // Kept loops aren't brought up again either: they live in the sidebar.
  const later = trackLoops([d1, d2, d3], "new day, what's a good podcast", "2026/11/23 (Mon)", { kept: [key] });
  assert.deepEqual([later.due.mention, later.due.lastCall], [[], []]);
});

test("answering the last call in your own words takes it up instead", () => {
  const { loops } = trackLoops([d1, d2, d3], "oh right, yes write the landlord email please", d3.id);
  assert.equal(loops[0]!.status, "taken");
});

test("'go', 'no' and answering in your own words close the loop, and closed loops never come back", () => {
  const offer = (reply: string) => [day("2026/11/20 (Fri)", [u("my landlord still hasn't fixed the heater"), a(OFFER), u(reply), a("Okay.")])];
  const next = "what should i get my mom for her birthday";
  for (const [reply, status] of [
    ["go", "taken"],
    ["no", "declined"],
    ["yeah draft the email but keep it short", "taken"],
  ] as const) {
    const { loops, due } = trackLoops(offer(reply), next, "2026/11/21 (Sat)");
    assert.equal(loops[0]!.status, status, reply);
    assert.deepEqual(due.mention, [], reply);
  }
});

test("a reply that skips the line doesn't count as a mention, and after two misses the offer just stays open", () => {
  const skipped = (id: string) => day(id, [u("what's a good stretch for my back"), a("Try a cat-cow stretch, ten slow reps.")]);
  const history = [d1, skipped("2026/11/21 (Sat)"), skipped("2026/11/22 (Sun)")];
  const { loops, due } = trackLoops(history, "any tips for sleeping better", "2026/11/23 (Mon)");
  assert.equal(loops[0]!.mentions.length, 0);
  assert.equal(loops[0]!.offered.length, 2);
  assert.equal(loops[0]!.status, "open");
  assert.deepEqual(due.mention, []);
});

test("the same offer made again is the same loop, and several are bundled into one line", () => {
  const history = [
    day("2026/11/20 (Fri)", [
      u("my landlord still hasn't fixed the heater"),
      a(OFFER),
      u("hold on"),
      a("Sure. Want me to draft a short email to your landlord citing the clause?"),
      u("the shard upload keeps failing too"),
      a("It's the 64 MB limit. Should I write a script that splits the files?"),
    ]),
  ];
  const { loops, due } = trackLoops(history, "what should i get my mom for her birthday", "2026/11/21 (Sat)");
  assert.equal(loops.length, 2);
  assert.deepEqual(due.mention.map((l) => l.text), ["Should I write a script that splits the files?", "Want me to draft a short email to your landlord citing that clause?"]);
});

test("circling back to an archived offer gets 'we dug into this on <date> and landed on'", () => {
  const history = [...filler, d1, d2, { ...d3, turns: [...d3.turns, u("thanks, what color should i paint the door"), a("A satin finish in a warm gray.")] }];
  const p = buildPacket({ history, message: "my landlord still hasn't fixed the heater, what was that lease thing", profile, currentSessionId: "2026/11/24 (Tue)" });
  assert.deepEqual(p.loops.circled.map((l) => l.key), [key]);
  assert.match(p.text, /We dug into this on 2026\/11\/20 \(Fri\) and landed on: "That's past the 7 days your lease allows/);
});

test("'start fresh' keeps the archived material out of the packet and search until it's asked for", () => {
  const history = [...filler, d1, d2, { ...d3, turns: [...d3.turns, u("thanks, what color should i paint the door"), a("A satin finish in a warm gray.")] }];
  const message = "my landlord still hasn't fixed the heater, starting over on this";
  const plain = messagePrompt({ system: "S", history, message, profile, currentSessionId: "2026/11/24 (Tue)" });
  assert.match(plain.sent, /past the 7 days/);
  const fresh = messagePrompt({ system: "S", history, message, profile, currentSessionId: "2026/11/24 (Tue)", loops: { fresh: [key] } });
  assert.deepEqual(fresh.packet.loops.circled, []);
  assert.doesNotMatch(fresh.sent, /past the 7 days|still hasn't fixed the heater/);
  assert.doesNotMatch(fresh.search("landlord heater lease"), /past the 7 days/);
  // Asking for it brings it back.
  const asked = messagePrompt({ system: "S", history, message: "remind me what we found about the landlord and the heater lease clause", profile, currentSessionId: "2026/11/24 (Tue)", loops: { fresh: [key] } });
  assert.deepEqual(asked.packet.loops.hidden, []);
  assert.match(asked.sent, /past the 7 days/);
});

test("the loop lines go through messagePrompt in the shipped tools form, so the evals see them", () => {
  const { block, packet } = messagePrompt({ system: "S", history: [...filler, d1], message: "what should i get my mom for her birthday", profile: PROFILES.claude });
  assert.equal(packet.loops.mention.length, 1);
  assert.match(block, /never answered[\s\S]*draft a short email/);
});

test("a side thread stays quiet but still hides fresh-start material", () => {
  const p = buildPacket({ history: [...filler, d1], message: "what should i get my mom for her birthday", profile, loops: { quiet: true } });
  assert.deepEqual(p.loops.mention, []);
  assert.doesNotMatch(p.text, /never answered/);
});
