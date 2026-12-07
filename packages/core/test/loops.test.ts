// The open-loop lifecycle: an offer the user never answered comes back once at a natural break, then as a last call,
// then silence archives it; circling back to an archived one gets a "we dug into this" line, and "start fresh" hides it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildPacket, loopStates, marksToTaps, messagePrompt, PROFILES, rebuildLedger, turnLoops, type LoopMarks, type Session, type Turn } from "../src/index.ts";
import { filler } from "./fixtures.ts";

/** Every offer's state once `message` is in the log, and what its packet does with them; `marks` are taps from the old format. */
function trackLoops(history: Session[], message?: string, currentSessionId?: string, marks: LoopMarks = {}) {
  const taps = marksToTaps(marks);
  const ledger = rebuildLedger(history, taps);
  const due = message === undefined ? { mention: [], lastCall: [], circled: [], hidden: [] } : turnLoops(ledger, history, message, currentSessionId).due;
  if (message === undefined) return { loops: loopStates(ledger, history), due };
  const at = history.findIndex((s) => s.id === currentSessionId && s.turns.length);
  const sent = at >= 0 ? history.map((s, i) => (i === at ? { ...s, turns: [...s.turns, u(message)] } : s)) : [...history, { id: currentSessionId ?? "new", date: currentSessionId, turns: [u(message)] }];
  return { loops: loopStates(rebuildLedger(sent, taps), sent), due };
}
const withTaps = (history: Session[], marks: LoopMarks) => rebuildLedger(history, marksToTaps(marks));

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
  assert.match(next.text, /never answered[\s\S]*\n- \[t[a-z0-9]+\] 2026\/11\/20 \(Fri\), about "my landlord still hasn't fixed the heater": "Want me to draft a short email to your landlord/);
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
  assert.match(p.text, /last time you'll bring them up, and if nothing's said they get archived[^\n]*\n- [^\n]*: "Want me to draft/);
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
  const { loops } = trackLoops([d1, d2, d3], "yes, draft the email please", d3.id);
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

test("a reply that skips the line doesn't count as a mention, and after two misses silence archives it", () => {
  const skipped = (id: string) => day(id, [u("what's a good stretch for my back"), a("Try a cat-cow stretch, ten slow reps.")]);
  const history = [d1, skipped("2026/11/21 (Sat)"), skipped("2026/11/22 (Sun)")];
  const { loops, due } = trackLoops(history, "any tips for sleeping better", "2026/11/23 (Mon)");
  assert.equal(loops[0]!.mentions.length, 0);
  assert.equal(loops[0]!.offered.length, 2);
  assert.equal(loops[0]!.status, "archived");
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
  const fresh = messagePrompt({ system: "S", history, message, profile, currentSessionId: "2026/11/24 (Tue)", offers: withTaps(history, { fresh: [key] }) });
  assert.deepEqual(fresh.packet.loops.circled, []);
  assert.doesNotMatch(fresh.sent, /past the 7 days|still hasn't fixed the heater/);
  assert.doesNotMatch(fresh.search("landlord heater lease"), /past the 7 days/);
  // Asking for it brings it back.
  const asked = messagePrompt({ system: "S", history, message: "remind me what we found about the landlord and the heater lease clause", profile, currentSessionId: "2026/11/24 (Tue)", offers: withTaps(history, { fresh: [key] }) });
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
  const history = [...filler, d1, d2, { ...d3, turns: [...d3.turns, u("thanks, what color should i paint the door"), a("A satin finish in a warm gray.")] }];
  const thread = messagePrompt({ system: "S", history, message: "my landlord still hasn't fixed the heater, starting over", profile, offers: withTaps(history, { fresh: [key] }), loops: { quiet: true } });
  assert.equal(thread.packet.loops.hidden.length, 2);
  assert.doesNotMatch(thread.sent + thread.search("landlord heater lease"), /past the 7 days/);
});

// ---- Silence is never a yes: regressions from the review.

const split = (id: string, before: string, offer: string, next: string) =>
  day(id, [u(before), a(offer), u(next), a("Okay.")]);

test("an on-topic message that doesn't say yes doesn't take an offer up", () => {
  const h = [split("2026/11/20 (Fri)", "the leak under the sink is getting worse and the landlord won't call back", "Want me to draft the email to the landlord about the leak?", "wait the landlord already fixed the leak yesterday lol")];
  assert.equal(trackLoops(h).loops[0]!.status, "open");
  // A yes that names the offer by its own words does.
  const yes = [split("2026/11/20 (Fri)", "the leak under the sink is getting worse and the landlord won't call back", "Want me to draft the email to the landlord about the leak?", "yeah draft that email")];
  assert.equal(trackLoops(yes).loops[0]!.status, "taken");
});

test("an offer with no words of its own closes only on a plain 'go' right after it", () => {
  const vague = (next: string) => [split("2026/11/20 (Fri)", "can you fix the header too", "Done with the footer. Want me to do that too?", next)];
  assert.equal(trackLoops(vague("ok so what about dinner tonight")).loops[0]!.status, "open");
  assert.equal(trackLoops(vague("yes")).loops[0]!.status, "taken");
  // And no reply counts as bringing it back, so it can't reach a last call on any reply at all.
  const later = trackLoops([...vague("hmm"), day("2026/11/21 (Sat)", [u("what's for dinner"), a("Tacos. Want me to do that too?")])]).loops[0]!;
  assert.equal(later.mentions.length, 0);
});

test("a Spanish offer isn't taken up by an unrelated Spanish message", () => {
  const h = [split("2026/11/20 (Fri)", "el deploy falla otra vez", "¿Quieres que escriba el script para el deploy?", "oye que hora es en el centro")];
  assert.equal(trackLoops(h).loops[0]!.status, "open");
});

test("'no, …' correcting the answer doesn't turn down the offer that came with it; a plain 'no' does", () => {
  const reply = "About 200°F at your altitude. Should I write a script that splits the files?";
  const corrected = [split("2026/11/20 (Fri)", "what temp does water boil at here", reply, "no, phoenix is only 1100 ft so it's closer to 211")];
  assert.equal(trackLoops(corrected).loops[0]!.status, "open");
  assert.equal(trackLoops([split("2026/11/20 (Fri)", "what temp does water boil at here", reply, "no thanks")]).loops[0]!.status, "declined");
  assert.equal(trackLoops([split("2026/11/20 (Fri)", "what temp does water boil at here", reply, "no, don't write that script")]).loops[0]!.status, "declined");
});

test("every close can be undone: a reopened loop is open again", () => {
  const h = [split("2026/11/20 (Fri)", "the shard upload keeps failing", "It's the 64 MB limit. Should I write a script that splits the files?", "no")];
  const closed = trackLoops(h).loops[0]!;
  assert.equal(closed.status, "declined");
  const reopened = trackLoops(h, undefined, undefined, { reopened: [`${closed.key}@2026/11/20 (Fri)#2`] }).loops[0]!;
  assert.equal(reopened.status, "open");
});

test("side-thread sessions aren't part of the walk: a thread message isn't silence after a last call", () => {
  const offer = "It's the 64 MB limit. Should I write a script that splits the files?";
  const s1 = day("2026/11/20 (Fri)", [u("the shard upload keeps failing"), a(offer), u("ugh, anyway what's a good soup"), a("Lentil.")]);
  const s2 = day("2026/11/21 (Sat)", [u("what should i get my mom"), a("A scarf. Also, I can still write that script that splits the files.")]);
  const s3 = day("2026/11/22 (Sun)", [u("how do i fix a squeaky hinge"), a("WD-40. Last time I'll bring up the script that splits the files; if you don't say anything I'll archive it.")]);
  const thread: Session = { id: "2026/11/22 (Sun) · side thread “paint”", date: "2026/11/22 (Sun)", sideThread: true, turns: [u("which green paint holds up outdoors"), a("Exterior acrylic.")] };
  const { loops } = trackLoops([s1, s2, s3, thread], "yeah write the split script", s3.id);
  assert.equal(loops[0]!.status, "taken");
  assert.equal(trackLoops([s1, s2, s3, thread]).loops[0]!.status, "open", "the thread's message didn't archive it");
});

test("talking over a last call isn't silence: it doesn't archive, and that mention doesn't count", () => {
  const { loops } = trackLoops([d1, d2, d3], '[The user interrupted you; they heard up to "WD-40 on the pin."]\n\nwait what color should i paint it', d3.id);
  assert.equal(loops[0]!.status, "open");
  assert.equal(loops[0]!.mentions.length, 1);
  assert.equal(loops[0]!.unheard, true);
});

test("'start fresh' masks only the offer's two turns; the rest of the unit stays, and 'what was…' unlocks it", () => {
  const offer = "The bucket has a 64 MB per-file limit, so that's it. Should I write a script that splits the files?";
  const s1 = day("2026/11/10 (Tue)", [u("why does the shard upload keep failing"), a(offer), u("also is a bucket hat dorky"), a("Not at all, bucket hats are back.")]);
  const quiet = (id: string) => day(id, [u(`random thing ${id}`), a("Sure.")]);
  const history = [s1, quiet("2026/11/11 (Wed)"), quiet("2026/11/12 (Thu)"), quiet("2026/11/13 (Fri)"), quiet("2026/11/14 (Sat)")];
  const k = "2026/11/10 (Tue)#1/0";
  assert.equal(trackLoops(history).loops[0]!.status, "archived");
  const fresh = messagePrompt({ system: "S", history, message: "the shard upload is failing again, new plan", profile, currentSessionId: "2026/11/20 (Fri)", offers: withTaps(history, { fresh: [k] }) });
  assert.doesNotMatch(fresh.search("per-file size limit bucket shard upload"), /64 MB/);
  assert.match(fresh.search("is a bucket hat dorky"), /bucket hats are back/);
  const asked = messagePrompt({ system: "S", history, message: "what was the per-file size limit on the bucket for the shard upload", profile, currentSessionId: "2026/11/20 (Fri)", offers: withTaps(history, { fresh: [k] }) });
  assert.deepEqual(asked.packet.loops.hidden, []);
  assert.match(asked.search("per-file size limit bucket shard upload"), /64 MB/);
});

test("on upgrade, old offers nobody brought back archive quietly instead of flooding the open list", () => {
  const days = Array.from({ length: 10 }, (_, i) => {
    const id = `2026/11/${String(i + 10).padStart(2, "0")}`;
    return day(id, [u(`question ${i} about topic${i} things`), a(`Answer ${i}. Want me to make a checklist for topic${i} widget${i}?`), u(`ok thanks, unrelated note ${i}`), a("Sure.")]);
  });
  const { loops } = trackLoops(days, "what's new today", "2026/11/25");
  assert.equal(loops.length, 10);
  assert.ok(loops.filter((l) => l.status === "open").length <= 3);
  assert.ok(loops.filter((l) => l.status === "archived").length >= 7);
});

test("thousands of turns, an offer in every reply and every message a topic change, stay fast", () => {
  // 8,000 turns: the walk grows with the history, not its square (this took minutes before the fix).
  const history: Session[] = Array.from({ length: 80 }, (_, d) => ({
    id: `day${String(d).padStart(2, "0")}`,
    date: `2026/10/${String(d % 28 + 1).padStart(2, "0")}`,
    turns: Array.from({ length: 50 }, (_, j) => {
      const i = d * 50 + j;
      return [u(`alpha${i} bravo${i} charlie${i} delta${i}`), a(`Echo${i}. Want me to build foxtrot${i} golf${i} hotel${i}?`)];
    }).flat(),
  }));
  const start = performance.now();
  const { loops } = trackLoops(history, "india juliet kilo lima", "day79");
  const ms = performance.now() - start;
  assert.equal(loops.length, 4000);
  assert.ok(ms < 4000, `took ${Math.round(ms)} ms`);
});

test("an unanswered offer's packet line has its reply's turn ID and what it was about, once per offer", async () => {
  const { loopLines } = await import("../src/index.ts");
  const l = { key: "20261206-090700000-ab12/0", text: "I can check the repo. Just say the word.", date: "2026/12/06 (Sun) 09:07", about: "beep / packet", unheard: false, from: { sessionId: "s", turn: 1 } } as never;
  const lines = loopLines({ mention: [l, { ...(l as object), key: "20261206-091000000-cd34/0" } as never], lastCall: [], circled: [], hidden: [] });
  assert.deepEqual(lines.filter((x) => x.startsWith("- ")), ['- [ab12] 2026/12/06 (Sun) 09:07, about "beep / packet": "I can check the repo. Just say the word."']);
});
