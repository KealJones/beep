import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { tune } from "../src/sounds.ts";

const sha = (s: string) => new Uint8Array(createHash("sha256").update(s).digest());

test("the beep's tune is the same for the same conversation and changes with it", () => {
  const a = tune(sha('[[],"hi"]'));
  assert.deepEqual(a, tune(sha('[[],"hi"]')));
  assert.notDeepEqual(a, tune(sha('[[],"hi!"]')));
  assert.equal(a.length, 4);
  assert.ok(a.every(([hz]) => hz >= 523 && hz <= 1319));
});
