import assert from "node:assert/strict";
import { test } from "node:test";
import { migrateDays, newTurn } from "@beep/core";
import { asLog, loadLog, LOG_KEY, OLD_HISTORY_KEY, rekey, rekeyThreads, storeKeys } from "../src/store.ts";

function memStore(full = false) {
  const m = new Map<string, string>();
  return {
    m,
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => {
      if (full && k === LOG_KEY) throw new Error("QuotaExceededError");
      m.set(k, v);
    },
    removeItem: (k: string) => void m.delete(k),
  };
}

const day = "2026/11/27 (Fri)";
const oldHistory = [{ id: day, date: day, turns: [{ role: "user", content: "hi" }, { role: "assistant", content: "hey!" }] }];

test("old per-day history becomes the log once, and the old copy goes", () => {
  const store = memStore();
  store.setItem(OLD_HISTORY_KEY, JSON.stringify(oldHistory));
  const log = loadLog(store);
  assert.deepEqual(log, migrateDays(oldHistory as never));
  assert.equal(store.getItem(OLD_HISTORY_KEY), null);
  assert.deepEqual(JSON.parse(store.getItem(LOG_KEY)!), log);
  // Loading again reads the log as saved.
  assert.deepEqual(loadLog(store), log);
});

test("when the log can't be written, the old history stays where it was", () => {
  const store = memStore(true);
  const raw = JSON.stringify(oldHistory);
  store.setItem(OLD_HISTORY_KEY, raw);
  assert.equal(loadLog(store).length, 2);
  assert.equal(store.getItem(OLD_HISTORY_KEY), raw);
});

test("unreadable old history is left alone", () => {
  const store = memStore();
  store.setItem(OLD_HISTORY_KEY, JSON.stringify([{ nope: true }]));
  assert.deepEqual(loadLog(store), []);
  assert.notEqual(store.getItem(OLD_HISTORY_KEY), null);
});

test("an export of either shape imports, anything else is refused", () => {
  const log = [newTurn("user", "a", new Date("2026-11-30T10:00:00.000Z"))];
  assert.deepEqual(asLog({ log }), log);
  assert.deepEqual(asLog({ history: oldHistory }), migrateDays(oldHistory as never));
  assert.equal(asLog({ history: [{ id: 1 }] }), null);
  assert.equal(asLog({ log: [{ id: "x", at: "", role: "user", content: "a" }] }), null);
});

test("packets, tool records and side threads under old keys move to turn IDs", () => {
  const log = migrateDays(oldHistory as never);
  const [hi, hey] = log;
  const packets: Record<string, { text: string }> = { [`${day}#0`]: { text: "OLD" }, other: { text: "kept" } };
  rekey(log, packets);
  assert.deepEqual(packets, { [hi!.id]: { text: "OLD" }, other: { text: "kept" } });
  const threads = [{ parent: `${day}#1`, after: `${day}#1` }, { parent: hi!.id }];
  rekeyThreads(log, threads);
  assert.deepEqual(threads, [{ parent: hey!.id, after: hey!.id }, { parent: hi!.id }]);
  assert.deepEqual(storeKeys(hi!), [hi!.id, `${day}#0`]);
  assert.deepEqual(storeKeys(newTurn("user", "x")).length, 1);
});
