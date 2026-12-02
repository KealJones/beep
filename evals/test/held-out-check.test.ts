// The held-out check: its slice never overlaps dev, and its overfit rule is the one written down before the run.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PROFILES } from "@beep/core";
import { devSlice, headlineHeldOut, type RecallRun } from "../src/cli.ts";
import type { Question } from "../src/longmemeval.ts";
import { BARS, effect, verdict } from "../loop/held-out-check.ts";

const ids = (name: string) => (JSON.parse(readFileSync(new URL(`../slices/${name}`, import.meta.url), "utf8")) as { ids: string[] }).ids;

test("the held-out slice is 100 questions, none of them in dev", () => {
  const held = ids("longmemeval-s-heldout100.json");
  const dev = new Set(ids("longmemeval-s-dev50.json"));
  assert.equal(new Set(held).size, 100);
  assert.ok(held.every((id) => !dev.has(id)));
});

const run = (id: string, complete: boolean, tokens: number) => ({ q: { id }, complete, tokens, sessionRecall: 1, turnRecall: 1 }) as unknown as RecallRun;

test("a bar's effect counts the questions it loses and gains against the same runs with it off", () => {
  const on = [run("a", false, 100), run("b", true, 100), run("c", true, 100)];
  const off = [run("a", true, 300), run("b", false, 300), run("c", true, 300)];
  assert.deepEqual(effect(on, off, (r) => r.complete), { n: 3, lost: 1, gained: 1, saved: 200 });
});

test("overfit needs a held-out cost at least 2 points over dev's and at least 2 questions net", () => {
  const e = (lost: number, gained: number, n: number) => ({ n, lost, gained, saved: 0 });
  assert.equal(verdict(e(0, 0, 47), e(2, 0, 95)), "**looks overfit**");
  assert.equal(verdict(e(0, 0, 47), e(1, 0, 95)), "holds");
  assert.equal(verdict(e(1, 0, 47), e(3, 0, 95)), "holds");
  assert.equal(verdict(e(2, 0, 47), e(0, 0, 95)), "holds (costs less on held-out)");
});

test("each bar's off switch changes only that bar", () => {
  for (const profile of Object.values(PROFILES)) {
    for (const bar of BARS.filter((b) => b.applies(profile))) {
      const off = bar.off(profile) as unknown as Record<string, unknown>;
      const changed = Object.keys(off).filter((k) => off[k] !== (profile as unknown as Record<string, unknown>)[k]);
      assert.deepEqual(changed, [bar.name], `${profile.name} ${bar.name}`);
    }
  }
});

test("a headline held-out run leaves out the 100 the check saw, as well as dev", () => {
  const q = (id: string, n: number) =>
    ({ id, type: "single-session-user", question: "q", date: "d", answer: "a", abstention: false, sessions: [{ id: "chat-1", turns: [{ role: "user", content: `fact number ${n} for ${id}` }] }], evidence: { sessions: ["chat-1"], turns: ["chat-1#0"] } }) as Question;
  const devIds = ids("longmemeval-s-dev50.json").slice(0, 3);
  const seenIds = ids("longmemeval-s-heldout100.json").slice(0, 3);
  const all = [...devIds, ...seenIds, "fresh-1", "fresh-2"].map(q);
  const { questions, seen } = headlineHeldOut(all, devSlice(all));
  assert.deepEqual(questions.map((x) => x.id), ["fresh-1", "fresh-2"]);
  assert.equal(seen, 3);
});
