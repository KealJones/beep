// The offers ledger: a record per offer, appended as replies make them, with statuses as events. Caught up turn by turn,
// it must always equal one rebuilt from the whole log with the same taps.
import { test } from "node:test";
import assert from "node:assert/strict";
import { emptyLedger, loopStates, marksToTaps, newTurn, rebuildLedger, sessionsOf, tapOffer, tapsOf, updateLedger, type LogTurn } from "../src/index.ts";

/** A message and its reply, `minutes` after `start`. */
const start = new Date("2026-11-30T22:00:00.000Z");
const exchange = (minutes: number, message: string, reply: string): LogTurn[] => {
  const at = new Date(start.getTime() + minutes * 60_000);
  const asked = newTurn("user", message, at);
  return [asked, newTurn("assistant", reply, new Date(at.getTime() + 5_000), asked.id)];
};

// Hours apart and across midnight UTC (and local midnight for most zones), with offers taken, turned down, ignored,
// made again, brought back and archived.
const script: [number, string, string][] = [
  [0, "the shard upload keeps failing", "It's the 64 MB limit. Should I write a script that splits the files?"],
  [2, "hm, what about the logs", "They rotate daily. Want me to add a size cap to them?"],
  [3, "no", "Okay, leaving the logs alone."],
  [95, "my landlord still hasn't fixed the heater", "That's past the 7 days your lease allows. Want me to draft a short email to your landlord citing that clause?"],
  [97, "what's a good soup for tonight", "White bean and kale. If you'd like, I can also write the shopping list?"],
  [130, "how long do beans take", "About an hour. Want me to set a timer?"],
  [131, "go", "Timer set for an hour."],
  [400, "what should i get my mom for her birthday", "A scarf. Also, if you still want it, I can draft that email to your landlord about the clause."],
  [402, "cool, and a card?", "A handwritten one."],
  [900, "how do i fix a squeaky hinge", "WD-40 on the pin. Last time I'll bring up the landlord email draft citing the clause; if you don't say anything, I'll archive it."],
  [903, "thanks, what color should i paint the door", "A warm gray. Should I write a script that splits the files?"],
  [905, "do all that", "Splitting script coming up."],
  [1500, "my landlord still hasn't fixed the heater, what was that lease thing", "We dug into it on the 30th: past the 7 days your lease allows."],
];
const fullLog = script.flatMap(([m, q, r]) => exchange(m, q, r));

test("an offer is appended when a reply makes it, with its reply's turn ID, its text, when, and an 'open' event", () => {
  const log = fullLog.slice(0, 2);
  const ledger = rebuildLedger(log);
  assert.equal(ledger.offers.length, 1);
  const [o] = ledger.offers;
  assert.deepEqual({ id: o!.id, turn: o!.turn, text: o!.text, at: o!.at }, { id: `${log[1]!.id}/0`, turn: log[1]!.id, text: "Should I write a script that splits the files?", at: log[1]!.at });
  assert.deepEqual(o!.events, [{ status: "open", at: log[1]!.at, turn: log[1]!.id }]);
  assert.deepEqual(ledger.seen, { turn: log[1]!.id, count: 2, session: log[0]!.id });
});

test("statuses are events added in order: declined, taken by 'go' and by 'do all that', brought back, archived", () => {
  const ledger = rebuildLedger(fullLog);
  const by = (text: RegExp) => ledger.offers.find((o) => text.test(o.text))!;
  const statuses = (text: RegExp) => by(text).events.map((e) => e.status);
  assert.deepEqual(statuses(/size cap/), ["open", "declined"]);
  assert.equal(by(/size cap/).events[1]!.turn, fullLog[4]!.id, "the 'no' that turned it down");
  assert.deepEqual(statuses(/set a timer/), ["open", "taken"]);
  assert.deepEqual(by(/set a timer/).events[1]!.span, [fullLog[11]!.id], "'go' right after: the span is the offer's reply alone");
  // Skipped at two breaks, silence archived it; made again hours later it's a new offer, and "do all that" took that one.
  const splits = ledger.offers.filter((o) => /splits the files/.test(o.text));
  assert.deepEqual(splits.map((o) => o.events.map((e) => e.status)), [["open", "carried", "carried", "archived"], ["open", "taken"]]);
  // Brought back, then the last call, then silence archived it.
  const landlord = statuses(/landlord/);
  assert.ok(landlord.indexOf("mentioned") < landlord.indexOf("last-call") && landlord.indexOf("last-call") < landlord.indexOf("archived"), landlord.join(" "));
  // Nothing an event says is worked out again: the status read back is the last word of its events.
  assert.deepEqual(loopStates(ledger, sessionsOf(fullLog)).map((l) => l.status), ledger.offers.map((o) => (o.events.findLast((e) => ["open", "taken", "declined", "archived"].includes(e.status))!.status)));
});

test("caught up turn by turn, with taps in between, the ledger equals one rebuilt from the whole log", () => {
  const log: LogTurn[] = [];
  const ledger = emptyLedger();
  for (let i = 0; i < fullLog.length; i += 2) {
    log.push(fullLog[i]!, fullLog[i + 1]!);
    updateLedger(ledger, log);
    // A reopen of the declined size cap, a "keep it" on the landlord email, and "start fresh" on the archived shopping list, undone.
    const id = (text: RegExp) => ledger.offers.find((o) => text.test(o.text))!.id;
    if (i === 6) assert.ok(tapOffer(ledger, id(/size cap/), "reopened", new Date(start.getTime() + 96 * 60_000)));
    if (i === 8) tapOffer(ledger, id(/landlord/), "kept", new Date(start.getTime() + 100 * 60_000));
    if (i === 18) tapOffer(ledger, id(/shopping list/), "fresh", new Date(start.getTime() + 904 * 60_000));
    if (i === 20) tapOffer(ledger, id(/shopping list/), "unfresh", new Date(start.getTime() + 906 * 60_000));
    assert.deepEqual(JSON.parse(JSON.stringify(ledger)), JSON.parse(JSON.stringify(rebuildLedger(log, tapsOf(ledger)))), `after turn ${i + 1}`);
  }
  // The taps are events, and they count: the landlord email, kept, wasn't archived after its last call.
  const states = loopStates(ledger, sessionsOf(log));
  const events = (text: RegExp) => ledger.offers.find((o) => text.test(o.text))!.events.map((e) => e.status);
  assert.deepEqual(events(/size cap/).slice(0, 3), ["open", "declined", "reopened"]);
  assert.ok(events(/landlord/).includes("last-call") && !events(/landlord/).includes("archived"));
  assert.deepEqual([states.find((l) => /landlord/.test(l.text))!.status, states.find((l) => /landlord/.test(l.text))!.kept], ["open", true]);
  assert.deepEqual(events(/shopping list/).filter((s) => s.endsWith("fresh")), ["fresh", "unfresh"]);
  assert.equal(states.find((l) => /shopping list/.test(l.text))!.fresh, false);
  // Sessions split at the long gaps, across midnight, and the ledger counted them as it went.
  assert.ok(sessionsOf(log).length >= 5);
  assert.equal(ledger.walk.session, sessionsOf(log).length - 1);
});

test("an update reads only the turns after the last one it saw; a log changed under it (a pull, a deletion) rebuilds", () => {
  const ledger = rebuildLedger(fullLog.slice(0, 6));
  const before = JSON.stringify(ledger);
  assert.equal(JSON.stringify(updateLedger(ledger, fullLog.slice(0, 6))), before, "nothing new, nothing changed");
  // An older exchange pulled in from another device lands before what the ledger saw.
  const pulled = [...exchange(-60, "earlier: can you check the router?", "Sure. Want me to reboot it?"), ...fullLog.slice(0, 6)];
  updateLedger(ledger, pulled);
  assert.deepEqual(ledger, rebuildLedger(pulled));
  assert.match(ledger.offers[0]!.text, /reboot/);
  // A deleted turn: the one it saw last is gone.
  const deleted = pulled.slice(0, -2);
  updateLedger(ledger, deleted);
  assert.deepEqual(ledger, rebuildLedger(deleted));
});

test("taps from before the ledger move in as events: keep and start fresh from the offer, a reopen right after its close", () => {
  const log = fullLog.slice(0, 6);
  const cap = `${log[3]!.id}/0`;
  const split = `${log[1]!.id}/0`;
  const taps = marksToTaps({ kept: [split], fresh: [split], reopened: [`${cap}@${log[4]!.id}`] });
  assert.deepEqual(taps, [
    { id: split, status: "kept", after: log[1]!.id },
    { id: split, status: "fresh", after: log[1]!.id },
    { id: cap, status: "reopened", after: log[4]!.id },
  ]);
  const ledger = rebuildLedger(log, taps);
  const states = loopStates(ledger, sessionsOf(log));
  assert.deepEqual(states.map((l) => [l.status, l.kept, l.fresh]), [["open", true, true], ["open", false, false]]);
  assert.deepEqual(ledger.offers[1]!.events.map((e) => e.status), ["open", "declined", "reopened"]);
  // A tap on an offer the log doesn't have is kept for the next rebuild, not lost.
  const lost = rebuildLedger(log, [{ id: "gone/0", status: "kept" }]);
  assert.deepEqual(lost.unplaced, [{ id: "gone/0", status: "kept" }]);
  assert.deepEqual(rebuildLedger(log, tapsOf(lost)).unplaced, [{ id: "gone/0", status: "kept" }]);
});

test("an update reads only the new turns: what's said in the turns it already read never reaches it again", () => {
  const log = Array.from({ length: 2000 }, (_, i) => exchange(i * 40, `alpha${i} bravo${i} charlie${i}`, `Echo${i}. Want me to build foxtrot${i} golf${i}?`)).flat();
  const ledger = rebuildLedger(log);
  const made = ledger.offers.length;
  // Same turns, same IDs and times, but every old reply now offers something else: re-reading any of them would show.
  const changed = log.map((t) => (t.role === "assistant" ? { ...t, content: "Want me to rewrite history?" } : t));
  changed.push(...exchange(2000 * 40, "india juliet kilo", "Lima. Should I build mike november?"));
  updateLedger(ledger, changed);
  assert.equal(ledger.offers.length, made + 1);
  assert.equal(ledger.offers.at(-1)!.text, "Should I build mike november?");
  assert.ok(!ledger.offers.some((o) => /rewrite history/.test(o.text)));
});

test("a menu of next steps counts as offers, one per item", async () => {
  const { detectOffers } = await import("../src/index.ts");
  const reply = "Fun! Keep it simple:\n\n- **Time:** 2 hours max.\n- **Food:** pizza.\n\nTwo things I could do next:\n1. Write a day-of timeline.\n2. Draft a short invite text.";
  assert.deepEqual(detectOffers(reply), ["Write a day-of timeline.", "Draft a short invite text."]);
  assert.deepEqual(detectOffers("Here's what I found:\n- one\n- two"), []);
  assert.deepEqual(detectOffers("Done. Want me to add tests too?\n\nI can also:\n- update the README"), ["Want me to add tests too?", "update the README"]);
});

test("a bare \"just say the word\" takes the sentence before it as the offer", async () => {
  const { detectOffers } = await import("../src/index.ts");
  assert.deepEqual(detectOffers("Fixed. I can dig through the repo for where the cache key lives. Just say the word."), ["I can dig through the repo for where the cache key lives. Just say the word."]);
  // Already an offer, or nothing before it: no second, wordless one.
  assert.deepEqual(detectOffers("Want me to add tests? Just say the word."), ["Want me to add tests?"]);
  assert.deepEqual(detectOffers("Just say the word."), ["Just say the word."]);
});
