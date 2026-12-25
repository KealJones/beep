import assert from "node:assert/strict";
import { test } from "node:test";
import * as Outbox from "../src/outbox.ts";

const memStore = () => {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) };
};

test("a closed tab's messages come back once, oldest first; an open tab's stay with it", () => {
  const store = memStore();
  Outbox.add(store, { id: "1", text: "first", tab: "closed" });
  Outbox.add(store, { id: "2", text: "second", tab: "closed" });
  Outbox.add(store, { id: "3", text: "still going", tab: "open" });
  Outbox.add(store, { id: "4", text: "in a thread", tab: "closed", parent: "p1" });
  const claim = (open: string[], parent?: string) => Outbox.claim(store, new Set(open), "new", parent).map((w) => w.text);
  assert.deepEqual(claim(["open", "new"]), ["first", "second"]);
  assert.deepEqual(claim(["open", "new"]), [], "the new tab holds them now");
  assert.deepEqual(claim(["open", "new"], "p1"), ["in a thread"]);
  Outbox.release(store, "3");
  assert.deepEqual(claim(["new"]), ["still going"]);
  Outbox.drop(store, "1");
  assert.deepEqual(claim([]), ["second", "still going"], "a tab that closes without sending them again gives them back");
});

test("broken or full storage doesn't stop a send", () => {
  Outbox.add({ getItem: () => "{oops", setItem: () => { throw new Error("full"); } }, { id: "1", text: "x", tab: "t" });
  assert.deepEqual(Outbox.claim({ getItem: () => "{oops", setItem: () => {} }, new Set(), "t"), []);
});
