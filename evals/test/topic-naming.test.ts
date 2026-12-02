import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { TOPICS_NOTE } from "@beep/core";

test("the naming test's instruction is the one core's TOPICS_NOTE sends", () => {
  const py = readFileSync(new URL("../loop/topic-naming.py", import.meta.url), "utf8");
  const block = py.match(/^NESTED = \(\n([\s\S]*?)\n\)/m)![1]!;
  const text = [...block.matchAll(/^\s*"(.*)"$/gm)].map((m) => m[1]).join("");
  assert.ok(text.length > 200);
  assert.ok(TOPICS_NOTE.includes(text.trim()), "topic-naming.py's NESTED drifted from TOPICS_NOTE");
});
