import assert from "node:assert/strict";
import { test } from "node:test";
import { topicTree, TOPIC_SETTINGS } from "@beep/core";
import { badge, dayName, markThread, topicSettings, visibleTopics } from "../src/topics.ts";

const DAY = 86_400_000;
const day = (d: number, topics: string[]) => {
  const id = `2026/11/${String(d).padStart(2, "0")} (x)`;
  return { id, date: id, turns: [{ role: "user" as const, content: "m", topics }, { role: "assistant" as const, content: "ok" }] };
};

test("the sidebar hides archived areas and threads unless the toggle is on", () => {
  const history = [day(1, ["garden / tomato soil"]), day(20, ["beep / topic sidebar", "beep / packet tools [done]"])];
  const tree = topicTree(history, { now: new Date(2026, 10, 21).getTime(), settings: { archiveDays: 15 } });
  const off = visibleTopics(tree, false);
  assert.deepEqual(off.map(({ area, threads }) => [area.name, threads.map((t) => `${t.name}: ${badge(t)}`)]), [["beep", ["topic sidebar: active"]]]);
  const on = visibleTopics(tree, true);
  assert.deepEqual(on.map(({ area, threads }) => [area.name, area.state, threads.map((t) => `${t.name}: ${badge(t)}`)]), [
    ["beep", "active", ["topic sidebar: active", "packet tools: done"]],
    ["garden", "archived", ["tomato soil: archived"]],
  ]);
});

test("marking a thread replaces any earlier mark on it, under any of its names, and the tree follows", () => {
  const history = [day(20, ["beep / topic sidebar"]), day(21, ["beep / sidebar topics"])];
  const now = new Date(2026, 10, 21, 12).getTime();
  let tree = topicTree(history, { now });
  const [area] = tree.areas;
  const thread = area!.threads.find((t) => t.name === "topic sidebar")!;
  let marks = markThread([{ topic: "beep / topic sidebar", done: false, at: 1 }, { topic: "garden / soil", done: true, at: 2 }], area!, thread, true, now, { id: history[1]!.id, turns: 2 });
  assert.deepEqual(marks, [{ topic: "garden / soil", done: true, at: 2 }, { topic: "beep / topic sidebar", done: true, at: now, sessionId: history[1]!.id, turns: 2 }]);
  tree = topicTree(history, { now, marks });
  assert.equal(badge(tree.areas[0]!.threads.find((t) => t.name === "topic sidebar")!), "done");
  marks = markThread(marks, tree.areas[0]!, tree.areas[0]!.threads.find((t) => t.name === "topic sidebar")!, false, now + DAY);
  assert.equal(badge(topicTree(history, { now: now + DAY, marks }).areas[0]!.threads.find((t) => t.name === "topic sidebar")!), "active");
});

test("topic time settings read from storage, with core's defaults for missing or bad values", () => {
  const store = (v: Record<string, string>) => ({ getItem: (k: string) => v[k] ?? null });
  assert.deepEqual(topicSettings(store({})), TOPIC_SETTINGS);
  assert.deepEqual(topicSettings(store({ "beep:topic-quiet": "3", "beep:topic-archive": "nope" })), { quietDays: 3, archiveDays: TOPIC_SETTINGS.archiveDays });
});

test("dayName reads session ids as friendly days", () => {
  const now = new Date(2026, 10, 26, 15);
  assert.equal(dayName("2026/11/26 (Thu)", now), "Today");
  assert.equal(dayName("2026/11/25 (Wed)", now), "Yesterday");
  assert.equal(dayName("2026/11/20 (Fri)", now), "Fri, Nov 20");
  assert.equal(dayName("2025/12/31 (Wed)", now), "Wed, Dec 31, 2025");
});
