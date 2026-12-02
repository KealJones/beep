// The offers ledger: the model's offers calls, kept on its replies, read into a record per offer with statuses as
// events. Caught up turn by turn, it must always equal one rebuilt from the whole log with the same taps. No word in a
// message or a reply makes, takes or turns down an offer.
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildPacket, emptyLedger, loopStates, newTurn, OFFERS_HEAD, PROFILES, readOffersCall, rebuildLedger, sessionsOf, STALE_SESSIONS, tapOffer, tapsOf, updateLedger, type LogTurn, type OfferCall } from "../src/index.ts";

const start = new Date("2026-11-30T22:00:00.000Z");
/** A message and its reply `minutes` after `start`; `calls` gets the IDs of earlier replies, to mark their offers. */
type Step = [minutes: number, message: string, reply: string, calls?: (r: string[]) => OfferCall[]];
function chat(steps: Step[], log: LogTurn[] = []): LogTurn[] {
  const replies = log.filter((t) => t.role === "assistant").map((t) => t.id);
  for (const [minutes, message, reply, calls] of steps) {
    const at = new Date(start.getTime() + minutes * 60_000);
    const asked = newTurn("user", message, at);
    const answered = newTurn("assistant", reply, new Date(at.getTime() + 5_000), asked.id);
    const made = calls?.([...replies, answered.id]);
    if (made?.length) answered.offers = made;
    log.push(asked, answered);
    replies.push(answered.id);
  }
  return log;
}
/** The offer `n` of the reply `back` replies before this one. */
const at = (r: string[], back: number, n = 0) => `${r.at(-1 - back)}/${n}`;

// Hours apart and across midnight, with offers made, done without a "go", turned down, replaced, partly done, raised
// and left alone; and replies that read like offers but made none through the tool.
const script: Step[] = [
  [0, "the shard upload keeps failing", "It's the 64 MB limit. Want me to write a script that splits the files?", () => [{ make: ["Write a script that splits the files under 64 MB"] }]],
  [2, "hm, what about the logs", "They rotate daily. I could add a size cap, or ship them to the bucket.", () => [{ make: ["Add a size cap to the logs", "Ship the logs to the bucket"] }]],
  [3, "nah leave the logs", "Okay, leaving the logs alone.", (r) => [{ mark: [{ id: at(r, 1, 0), status: "declined" }, { id: at(r, 1, 1), status: "declined" }] }]],
  [95, "my landlord still hasn't fixed the heater", "That's past the 7 days your lease allows. Want me to draft an email citing the clause?", () => [{ make: ["Draft an email to the landlord citing the 7-day clause"] }]],
  [97, "also mention the cold nights", "Sure, I'll draft it with the cold nights in, when you say.", (r) => [{ make: ["Draft the landlord email with the clause and the cold nights"], mark: [{ id: at(r, 1), status: "replaced", by: "0" }] }]],
  [130, "what's a good soup for tonight", "White bean and kale. Want me to make you a shopping list?"],
  [400, "write the split script", "Here it is: split -b 60M. Also want me to add a retry?", (r) => [{ mark: [{ id: at(r, 6), status: "partly-done", note: "no checksums yet" }], make: ["Add a retry to the upload"] }]],
  [900, "how do i fix a squeaky hinge", "WD-40 on the pin. The landlord email is still on the table if you want it.", (r) => [{ mark: [{ id: at(r, 3), status: "raised" }] }]],
  [903, "go", "Here's the draft: Dear landlord, ... cold nights ...", (r) => [{ mark: [{ id: at(r, 4), status: "done" }] }]],
  [905, "do all that", "Which part? The retry is the only open one."],
  [2500, "morning! anything open?", "Just the retry for the upload."],
];
const fullLog = chat(script);
const replies = fullLog.filter((t) => t.role === "assistant").map((t) => t.id);
const statuses = (l = rebuildLedger(fullLog)) => Object.fromEntries(loopStates(l, sessionsOf(fullLog)).map((s) => [s.text, s.status]));

test("an offer is recorded only from the model's tool call, with its reply's turn ID, its text, when, and an 'open' event", () => {
  const log = chat(script.slice(0, 1));
  const [o] = rebuildLedger(log).offers;
  assert.deepEqual({ id: o!.id, turn: o!.turn, text: o!.text, at: o!.at }, { id: `${log[1]!.id}/0`, turn: log[1]!.id, text: "Write a script that splits the files under 64 MB", at: log[1]!.at });
  assert.deepEqual(o!.events, [{ status: "open", at: log[1]!.at, turn: log[1]!.id }]);
  // A reply that reads like an offer but made none through the tool makes none.
  assert.equal(rebuildLedger(chat([[0, "soup?", "Want me to make a shopping list? Say go."]])).offers.length, 0);
});

test("the model's marks are events: declined, replaced (by a new offer in the same call), partly done, raised, done; no word closes one", () => {
  const ledger = rebuildLedger(fullLog);
  assert.deepEqual(statuses(ledger), {
    "Write a script that splits the files under 64 MB": "open", // partly done, with what's left
    "Add a size cap to the logs": "declined",
    "Ship the logs to the bucket": "declined",
    "Draft an email to the landlord citing the 7-day clause": "replaced",
    "Draft the landlord email with the clause and the cold nights": "done",
    "Add a retry to the upload": "open",
  });
  const byText = (t: RegExp) => loopStates(ledger, sessionsOf(fullLog)).find((s) => t.test(s.text))!;
  assert.equal(byText(/splits/).note, "no checksums yet");
  assert.equal(byText(/7-day/).by, `${replies[4]}/0`);
  assert.equal(byText(/cold nights/).mentions.length, 1);
  // "do all that" and "go" alone did nothing: the "go" reply's own mark closed the email, and nothing closed the retry.
  assert.deepEqual(ledger.offers.find((o) => /retry/.test(o.text))!.events.map((e) => e.status), ["open"]);
});

test("a mark on an unknown offer is ignored, and a call with nothing usable records nothing", () => {
  assert.equal(readOffersCall({ make: [1, ""], mark: [{ id: "x/0", status: "finished" }] }), undefined);
  assert.deepEqual(readOffersCall({ make: [" a "], mark: [{ id: "x/0", status: "done", note: 3 }] }), { make: ["a"], mark: [{ id: "x/0", status: "done" }] });
  const log = chat([[0, "hi", "Hi.", () => [{ mark: [{ id: "nope/0", status: "done" }] }]]]);
  assert.deepEqual(rebuildLedger(log).offers, []);
});

test("caught up turn by turn, with taps in between, the ledger equals one rebuilt from the whole log", () => {
  const log: LogTurn[] = [];
  const ledger = emptyLedger();
  for (let i = 0; i < fullLog.length; i += 2) {
    log.push(fullLog[i]!, fullLog[i + 1]!);
    updateLedger(ledger, log);
    const id = (t: RegExp) => ledger.offers.find((o) => t.test(o.text))!.id;
    if (i === 6) assert.ok(tapOffer(ledger, id(/size cap/), "reopened", new Date(start.getTime() + 4 * 60_000)));
    if (i === 8) tapOffer(ledger, id(/cold nights/), "kept", new Date(start.getTime() + 98 * 60_000));
    if (i === 14) tapOffer(ledger, id(/cold nights/), "unkept", new Date(start.getTime() + 401 * 60_000));
    assert.deepEqual(JSON.parse(JSON.stringify(ledger)), JSON.parse(JSON.stringify(rebuildLedger(log, tapsOf(ledger)))), `after turn ${i + 1}`);
  }
  // A tap after the model's mark wins: the size cap the model marked declined opened again, until the clock archived it.
  assert.deepEqual(ledger.offers.find((o) => /size cap/.test(o.text))!.events.map((e) => e.status), ["open", "declined", "reopened", "archived"]);
  assert.ok(sessionsOf(log).length >= 5);
  assert.equal(ledger.walk.session, sessionsOf(log).length - 1);
});

test(`the clock: an offer nobody made or raised in ${STALE_SESSIONS} sessions is archived; raising it resets the clock; kept ones stay`, () => {
  const quiet = (from: number, n: number): Step[] => Array.from({ length: n }, (_, k) => [from + k * 60, `random thing ${k}`, "Sure."]);
  const offer: Step = [0, "soup?", "Want me to make a shopping list?", () => [{ make: ["Make a shopping list"] }]];
  const archived = rebuildLedger(chat([offer, ...quiet(60, STALE_SESSIONS)]));
  assert.deepEqual(archived.offers[0]!.events.map((e) => e.status), ["open", "archived"]);
  const raised = chat([offer, ...quiet(60, 1), [120, "hey", "Hey. The shopping list is still up for grabs.", (r) => [{ mark: [{ id: at(r, 2), status: "raised" }] }]], ...quiet(180, 2)]);
  assert.equal(loopStates(rebuildLedger(raised), sessionsOf(raised))[0]!.status, "open");
  const kept = chat([offer]);
  const ledger = rebuildLedger(kept);
  tapOffer(ledger, ledger.offers[0]!.id, "kept");
  chat(quiet(60, STALE_SESSIONS), kept);
  assert.equal(loopStates(updateLedger(ledger, kept), sessionsOf(kept))[0]!.status, "open");
});

test("an update reads only the turns after the last one it saw; a log changed under it (a pull, a deletion) rebuilds", () => {
  const ledger = rebuildLedger(fullLog.slice(0, 6));
  const before = JSON.stringify(ledger);
  assert.equal(JSON.stringify(updateLedger(ledger, fullLog.slice(0, 6))), before, "nothing new, nothing changed");
  // Turns already read aren't read again, even if their calls changed.
  const changed = fullLog.slice(0, 6).map((t) => (t.role === "assistant" ? { ...t, offers: [{ make: ["Rewrite history"] }] } : t));
  updateLedger(ledger, [...changed, ...fullLog.slice(6, 8)]);
  assert.ok(!ledger.offers.some((o) => o.text === "Rewrite history"));
  // An older exchange pulled in from another device lands before what the ledger saw: a rebuild.
  const pulled = [...chat([[-60, "can you check the router?", "Sure. Want me to reboot it?", () => [{ make: ["Reboot the router"] }]]]), ...fullLog.slice(0, 8)];
  updateLedger(ledger, pulled);
  assert.deepEqual(ledger, rebuildLedger(pulled));
  assert.equal(ledger.offers[0]!.text, "Reboot the router");
});

test("a ledger from before the tool keeps its offers and their events; new offers only come from the tool", () => {
  const v1 = {
    version: 1,
    offers: [{ id: `${replies[0]}/9`, turn: replies[0]!, text: "Should I write a script that splits the files?", events: [{ status: "open", turn: replies[0] }, { status: "kept", after: replies[0] }] }],
    seen: { turn: replies[0]!, count: 2, session: fullLog[0]!.id },
    walk: { session: 0, asked: true, since: {}, tables: [] },
  } as unknown as Parameters<typeof updateLedger>[0];
  const ledger = updateLedger(v1, fullLog);
  assert.equal(ledger.version, 2);
  const old = ledger.offers[0]!;
  assert.deepEqual([old.legacy, old.events.map((e) => e.status)], [2, ["open", "kept"]]);
  // The tool's offers come in after it, and a rebuild (keeping the old one as it was) agrees.
  assert.ok(ledger.offers.some((o) => o.text === "Write a script that splits the files under 64 MB"));
  const legacy = ledger.offers.filter((o) => o.legacy !== undefined).map((o) => ({ ...o, events: o.events.slice(0, o.legacy) }));
  assert.deepEqual(JSON.parse(JSON.stringify(rebuildLedger(fullLog, tapsOf(ledger), legacy))), JSON.parse(JSON.stringify(ledger)));
});

test("every turn's packet lists the latest reply's open offers, what was said since, and other open offers, all with IDs", () => {
  const log = chat(script.slice(0, 7));
  const history = sessionsOf(log);
  const replies = log.filter((t) => t.role === "assistant").map((t) => t.id);
  const p = buildPacket({ history, message: "ok", profile: PROFILES.claude, now: new Date(start.getTime() + 401 * 60_000) });
  const from = p.text.indexOf(OFFERS_HEAD);
  assert.ok(from >= 0, p.text);
  const lines = p.text.slice(from).split("\n");
  // The newest reply with open offers rides along raw, so nothing said since it is repeated here.
  assert.match(lines[1]!, /^From your reply of /);
  assert.equal(lines[2], `- [${replies[6]}/0] "Add a retry to the upload"`);
  assert.equal(lines[3], "Other open offers, newest first:");
  assert.equal(lines.filter((l) => l.startsWith(`- [${replies[6]}/0]`)).length, 1, "the latest reply's offers aren't listed twice");
  assert.ok(lines.some((l) => l.startsWith(`- [${replies[4]}/0] "Draft the landlord email with the clause and the cold nights"`)));
  assert.ok(lines.some((l) => l.startsWith(`- [${replies[0]}/0] "Write a script that splits the files under 64 MB" (partly done: no checksums yet)`)));
  assert.equal(p.offers[0]!.key, `${replies[6]}/0`);
  // An amendment since the offer comes word for word, oldest first, apart from the last reply riding along raw.
  const amended = chat([script[3]!, [96, "also mention the cold nights", "Got it."]]);
  const q = buildPacket({ history: sessionsOf(amended), message: "go", profile: PROFILES.claude, now: new Date(start.getTime() + 97 * 60_000) });
  assert.match(q.text, /What's been said since that reply, word for word, oldest first:\nuser \[[^\]]+\]: also mention the cold nights/);
  assert.doesNotMatch(q.text.slice(q.text.indexOf(OFFERS_HEAD)), /assistant \[[^\]]+\]: Got it\./);
  // None open: no section. A side thread gets none either.
  assert.ok(!buildPacket({ history: sessionsOf(chat([[0, "hi", "Hi."]])), message: "hi", profile: PROFILES.claude }).text.includes(OFFERS_HEAD));
  assert.ok(!buildPacket({ history, message: "ok", profile: PROFILES.claude, loops: { quiet: true } }).text.includes(OFFERS_HEAD));
});
