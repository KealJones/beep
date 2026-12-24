import assert from "node:assert/strict";
import { test } from "node:test";
import { migrateDays, newTurn, type LogTurn } from "@beep/core";
import { asLog, mergeSavedLog, mergeSavedPackets, migrateThreads, OLD_HISTORY_KEY, openLog, PREVIEW_LOG_KEY, rekey, storeKeys } from "../src/store.ts";

function memStore() {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k) };
}
/** IndexedDB's stand-in. `full` refuses writes, like a quota error. */
function memDb(saved?: unknown, full = false) {
  const db = {
    value: saved,
    load: async () => db.value,
    save: async (log: unknown) => {
      if (full) throw new Error("QuotaExceededError");
      db.value = structuredClone(log);
    },
  };
  return db;
}

const day = "2026/11/27 (Fri)";
const oldHistory = [{ id: day, date: day, turns: [{ role: "user", content: "hi" }, { role: "assistant", content: "hey!" }] }];

test("old per-day history moves into the log, and the old copy goes once the log is saved", async () => {
  const store = memStore();
  store.setItem(OLD_HISTORY_KEY, JSON.stringify(oldHistory));
  const db = memDb();
  const { log, ready, error } = await openLog(db, store);
  assert.deepEqual(log, migrateDays(oldHistory as never));
  assert.ok(ready);
  assert.equal(error, undefined);
  assert.equal(store.getItem(OLD_HISTORY_KEY), null);
  assert.deepEqual(db.value, log);
  assert.deepEqual((await openLog(db, store)).log, log);
});

test("an old build still open in another tab writes history after the move: the next load merges it, without duplicates", async () => {
  const store = memStore();
  store.setItem(OLD_HISTORY_KEY, JSON.stringify(oldHistory));
  const db = memDb();
  const { log: first } = await openLog(db, store);
  // A new exchange written by this build, then the old tab saves its whole history with one more exchange.
  const mine = newTurn("user", "new build", new Date("2026-11-28T09:00:00.000Z"));
  await db.save([...first, mine]);
  const oldTab = [{ id: day, turns: [...oldHistory[0]!.turns, { role: "user", content: "old tab" }, { role: "assistant", content: "seen" }] }];
  store.setItem(OLD_HISTORY_KEY, JSON.stringify(oldTab));
  const { log } = await openLog(db, store);
  assert.deepEqual(log.map((t) => t.content), ["hi", "hey!", "old tab", "seen", "new build"]);
  assert.equal(store.getItem(OLD_HISTORY_KEY), null);
});

test("a log a preview build kept in localStorage moves in too", async () => {
  const store = memStore();
  const preview = [newTurn("user", "from the preview", new Date("2026-11-30T10:00:00.000Z"))];
  store.setItem(PREVIEW_LOG_KEY, JSON.stringify(preview));
  const db = memDb();
  assert.deepEqual((await openLog(db, store)).log, preview);
  assert.equal(store.getItem(PREVIEW_LOG_KEY), null);
});

test("when the merged log can't be saved, the old copy stays and the page says so once", async () => {
  const store = memStore();
  const raw = JSON.stringify(oldHistory);
  store.setItem(OLD_HISTORY_KEY, raw);
  const { log, ready, error } = await openLog(memDb(undefined, true), store);
  assert.equal(log.length, 2);
  assert.ok(ready);
  assert.match(error!, /older copy was kept/);
  assert.equal(store.getItem(OLD_HISTORY_KEY), raw);
});

test("history with a day without a date is left alone, with a message; a log that can't be read isn't saved over", async () => {
  const store = memStore();
  store.setItem(OLD_HISTORY_KEY, JSON.stringify([{ id: "someday", turns: [{ role: "user", content: "x" }] }]));
  const result = await openLog(memDb(), store);
  assert.deepEqual(result.log, []);
  assert.match(result.error!, /day without a date/);
  assert.notEqual(store.getItem(OLD_HISTORY_KEY), null);
  const broken = await openLog(memDb([{ nope: true }]), memStore());
  assert.equal(broken.ready, false);
});

test("an export of either shape imports; undated days and anything else are refused", () => {
  const log = [newTurn("user", "a", new Date("2026-11-30T10:00:00.000Z"))];
  assert.deepEqual(asLog({ log }), log);
  assert.deepEqual(asLog({ history: oldHistory }), migrateDays(oldHistory as never));
  assert.equal(asLog({ history: [{ id: "someday", turns: [] }] }), null);
  assert.equal(asLog({ log: [{ id: "x", at: "", role: "user", content: "a" }] }), null);
});

test("packets under old keys move to turn IDs", () => {
  const log = migrateDays(oldHistory as never);
  const packets: Record<string, { text: string }> = { [`${day}#0`]: { text: "OLD" }, other: { text: "kept" } };
  rekey(log, packets);
  assert.deepEqual(packets, { [log[0]!.id]: { text: "OLD" }, other: { text: "kept" } });
  assert.deepEqual(storeKeys(log[0]!), [log[0]!.id, `${day}#0`]);
  assert.equal(storeKeys(newTurn("user", "x")).length, 1);
});

test("side threads from before the log: keys move to turn IDs, turns get IDs, tool records follow their message", () => {
  const log = migrateDays(oldHistory as never);
  const steps = [{ label: "$ ls" }];
  const thread = {
    id: "tabc",
    day,
    parent: `${day}#1`,
    after: `${day}#1`,
    turns: [{ role: "user" as const, content: "q" }, { role: "assistant" as const, content: "a" }] as (LogTurn | { role: "user" | "assistant"; content: string })[],
    steps: { 0: steps } as Record<string, unknown>,
  };
  const again = structuredClone(thread);
  migrateThreads(log, [thread]);
  assert.equal(thread.parent, log[1]!.id);
  assert.equal(thread.after, log[1]!.id);
  const [q, a] = thread.turns as LogTurn[];
  assert.equal(q!.legacy, "tabc#0");
  assert.equal(a!.re, q!.id);
  assert.deepEqual(thread.steps, { [q!.id]: steps });
  // Deterministic, so another browser agrees, and running it again changes nothing.
  migrateThreads(log, [again]);
  assert.deepEqual(again, thread);
  migrateThreads(log, [thread]);
  assert.deepEqual(again, thread);
});

test("main's things kept under old keys move to turn IDs: loop taps, note marks, and a thread turn's own day and topics", async () => {
  const { rekeyLoopMarks } = await import("../src/store.ts");
  const { rekeyMarks } = await import("../src/remembered.ts");
  const day = "2026/11/27 (Fri)";
  const log = migrateDays([{ id: day, turns: [{ role: "user", content: "a", topics: ["beep / log"] }, { role: "assistant", content: "Want me to do b?" }, { role: "user", content: "no" }, { role: "assistant", content: "ok" }] }]);
  assert.deepEqual(log[0]!.topics, ["beep / log"], "topics come along, and aren't in the hashed tag");
  assert.equal(log[0]!.id, migrateDays([{ id: day, turns: [{ role: "user", content: "a" }] }])[0]!.id);
  const marks = { kept: [`${day}#1/0`], fresh: ["other#9/0"], reopened: [`${day}#1/0@${day}#2`] };
  rekeyLoopMarks(log, marks);
  assert.deepEqual(marks, { kept: [`${log[1]!.id}/0`], fresh: ["other#9/0"], reopened: [`${log[1]!.id}/0@${log[2]!.id}`] });
  const notes = { [`${day}#0|coffee|black`]: { removed: true, at: 1 }, "x|y|z": { removed: false, at: 2 } };
  rekeyMarks(log, notes);
  assert.deepEqual(notes, { "x|y|z": { removed: false, at: 2 }, [`${log[0]!.id}|coffee|black`]: { removed: true, at: 1 } });
  // A side-thread turn an older build saved with its own day is dated by that day, and keeps its topics.
  const thread = { id: "t1", day, parent: `${day}#1`, turns: [{ role: "user" as const, content: "q", date: "2026/11/29 (Sun)", topics: ["home / paint"] }, { role: "assistant" as const, content: "r" }] };
  migrateThreads(log, [thread]);
  const [q] = thread.turns as LogTurn[];
  assert.equal(q!.id.slice(0, 8), "20261128", "the 29th's stand-in: 14 hours before its UTC midnight");
  assert.deepEqual(q!.topics, ["home / paint"]);
  assert.equal(thread.parent, log[1]!.id);
});

test("the offers ledger opens next to the log; a chat from before it gets one built, its old taps moved in and removed once saved", async () => {
  const { openOffers, LOOP_MARKS_KEY } = await import("../src/store.ts");
  const day = "2026/11/27 (Fri)";
  const log = migrateDays([{ id: day, turns: [{ role: "user", content: "the deploy is red" }, { role: "assistant", content: "Missing env var. Want me to push the fix?" }, { role: "user", content: "no" }, { role: "assistant", content: "ok" }] }]);
  const store = memStore();
  // Old taps under the old day keys: a reopen of the turned-down offer.
  store.setItem(LOOP_MARKS_KEY, JSON.stringify({ reopened: [`${day}#1/0@${day}#2`] }));
  const db = memDb();
  const opened = await openOffers(db, log, store);
  assert.equal(opened.ready, true);
  assert.deepEqual(opened.ledger.offers[0]!.events.map((e) => e.status), ["open", "declined", "reopened"]);
  assert.deepEqual(db.value, opened.ledger, "saved next to the log");
  assert.equal(store.getItem(LOOP_MARKS_KEY), null, "old taps removed once the ledger is saved");
  // The next open reads the saved one as it is.
  assert.equal((await openOffers(db, log, memStore())).ledger.offers[0]!.events.length, 3);
  // A store that refuses writes keeps the old taps.
  const kept = memStore();
  kept.setItem(LOOP_MARKS_KEY, "{}");
  await openOffers(memDb(undefined, true), log, kept);
  assert.equal(kept.getItem(LOOP_MARKS_KEY), "{}");
});

test("a pulled ledger's taps merge in, replayed on this log; with nothing new, the ledger stays as it is", async () => {
  const { mergeOffers } = await import("../src/store.ts");
  const { rebuildLedger, tapOffer } = await import("@beep/core");
  const asked = newTurn("user", "the deploy is red", new Date("2026-11-30T10:00:00Z"));
  const log = [asked, newTurn("assistant", "Missing env var. Want me to push the fix?", new Date("2026-11-30T10:00:05Z"), asked.id)];
  const mine = rebuildLedger(log);
  const theirs = rebuildLedger(log);
  tapOffer(theirs, theirs.offers[0]!.id, "kept", new Date("2026-11-30T11:00:00Z"));
  const merged = mergeOffers(mine, structuredClone(theirs), log);
  assert.deepEqual(merged.offers[0]!.events.map((e) => e.status), ["open", "kept"]);
  assert.equal(mergeOffers(merged, theirs, log), merged);
  assert.equal(mergeOffers(merged, { not: "a ledger" }, log), merged);
});

test("a save keeps what another tab saved, drops deleted turns, and never writes over a log it can't read", () => {
  const at = (m: number) => new Date(Date.UTC(2026, 11, 1, 9, m));
  const [a, b, c] = [newTurn("user", "mine", at(0)), newTurn("user", "theirs", at(1)), newTurn("user", "deleted", at(2))];
  assert.deepEqual(mergeSavedLog([a, c], [b, c], new Set([c.id])).map((t) => t.content), ["mine", "theirs"]);
  assert.deepEqual(mergeSavedLog([a], undefined, new Set()), [a]);
  assert.throws(() => mergeSavedLog([a], [{ id: "?" }], new Set()), /left as it was/);
  const kept = mergeSavedPackets({ [a.id]: "new" }, { [a.id]: "old", [b.id]: "b", [c.id]: "c", "2026/11/27 (Fri)#0": "moved" }, new Set([c.id]));
  assert.deepEqual(kept, { [a.id]: "new", [b.id]: "b" });
});
