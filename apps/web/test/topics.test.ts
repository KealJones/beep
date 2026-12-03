import assert from "node:assert/strict";
import { test } from "node:test";
import { migrateDays, newTurn, PROFILES, searchResults, sessionsOf, topicTree, TOPIC_SETTINGS, welcomeBack, type Session } from "@beep/core";
import { badge, cleanTopics, dayName, digHits, lastMessageAt, lastSentAt, markThread, rekeyTopicMarks, rememberWildcard, threadPage, topicSettings, visibleTopics, welcomeFor, welcomeHours } from "../src/topics.ts";
import { dayLabel } from "../src/chat.ts";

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
  let marks = markThread([{ topic: "beep / topic sidebar", done: false, at: 1 }, { topic: "garden / soil", done: true, at: 2 }], area!, thread, true, now, "20261121-110000000-aaaa");
  assert.deepEqual(marks, [{ topic: "garden / soil", done: true, at: 2 }, { topic: "beep / topic sidebar", done: true, at: now, turn: "20261121-110000000-aaaa" }]);
  tree = topicTree(history, { now, marks });
  assert.equal(badge(tree.areas[0]!.threads.find((t) => t.name === "topic sidebar")!), "done");
  marks = markThread(marks, tree.areas[0]!, tree.areas[0]!.threads.find((t) => t.name === "topic sidebar")!, false, now + DAY);
  assert.equal(badge(topicTree(history, { now: now + DAY, marks }).areas[0]!.threads.find((t) => t.name === "topic sidebar")!), "active");
});

test("Done gives way to a mention in any turn written after it, by turn ID, in the same session or after a break", () => {
  const morning = new Date(2026, 10, 30, 9);
  const log = migrateDays([{ id: "2026/11/29 (Sun)", turns: [{ role: "user", content: "m", topics: ["beep / topic sidebar"] }, { role: "assistant", content: "ok" }] }]);
  let tree = topicTree(sessionsOf(log), { now: morning.getTime() });
  const marks = markThread([], tree.areas[0]!, tree.areas[0]!.threads[0]!, true, morning.getTime(), log.at(-1)!.id);
  assert.equal(marks[0]!.turn, log[1]!.id);
  assert.equal(badge(topicTree(sessionsOf(log), { now: morning.getTime(), marks }).areas[0]!.threads[0]!), "done");
  // A message at 10:00 tagged with the thread: written after the mark's turn.
  const back = newTurn("user", "back to it", new Date(2026, 10, 30, 10));
  back.topics = ["beep / topic sidebar"];
  log.push(back, newTurn("assistant", "ok", new Date(2026, 10, 30, 10, 0, 5), back.id));
  tree = topicTree(sessionsOf(log), { now: new Date(2026, 10, 30, 10, 1).getTime(), marks });
  assert.equal(badge(tree.areas[0]!.threads[0]!), "active");
  // Marked again inside that live session, then mentioned a minute later: still by turn ID.
  const again = markThread(marks, tree.areas[0]!, tree.areas[0]!.threads[0]!, true, new Date(2026, 10, 30, 10, 2).getTime(), log.at(-1)!.id);
  assert.equal(badge(topicTree(sessionsOf(log), { now: new Date(2026, 10, 30, 10, 2).getTime(), marks: again }).areas[0]!.threads[0]!), "done");
  const more = newTurn("user", "one more thing", new Date(2026, 10, 30, 10, 3));
  more.topics = ["beep / topic sidebar"];
  log.push(more, newTurn("assistant", "ok", new Date(2026, 10, 30, 10, 3, 5), more.id));
  assert.equal(badge(topicTree(sessionsOf(log), { now: new Date(2026, 10, 30, 10, 4).getTime(), marks: again }).areas[0]!.threads[0]!), "active");
  // Marks saved with a session and its length move to the turn they stood at.
  const old = [{ topic: "beep / topic sidebar", done: true, at: 1, sessionId: back.id, turns: 2 }, { topic: "garden / soil", done: true, at: 2 }];
  rekeyTopicMarks(sessionsOf(log), old);
  assert.deepEqual(old, [{ topic: "beep / topic sidebar", done: true, at: 1, turn: log[3]!.id }, { topic: "garden / soil", done: true, at: 2 }]);
});

test("an import keeps only string topics and dates", () => {
  const history = [{ id: "a", turns: [
    { role: "user" as const, content: "x", topics: ["beep / docs", 3, null] as unknown as string[], date: 5 as unknown as string },
    { role: "user" as const, content: "y", topics: "beep / docs" as unknown as string[] },
    { role: "user" as const, content: "z", topics: [9] as unknown as string[] },
  ] }];
  cleanTopics(history);
  assert.deepEqual(history[0]!.turns, [{ role: "user", content: "x", topics: ["beep / docs"] }, { role: "user", content: "y" }, { role: "user", content: "z" }]);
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

const chat = (d: number, ...pairs: [user: string, reply: string, topics?: string[]][]): Session => {
  const id = `2026/11/${String(d).padStart(2, "0")} (x)`;
  return { id, date: id, turns: pairs.flatMap(([user, reply, topics]) => [{ role: "user" as const, content: user, ...(topics && { topics }) }, { role: "assistant" as const, content: reply }]) };
};

test("a thread's status page: its status, the last exchange, its open offers, and its status lines newest first", () => {
  const history = [
    chat(20, ["start the sidebar", "Sketched it. Want me to add a search box too?", ["beep / sidebar: layout sketched"]], ["what's for dinner", "Tacos. Want me to find a recipe?", ["life / dinner"]]),
    chat(21, ["ship the sidebar PR", "Opened PR #28. Should I ping for review once CI is green?", ["beep / sidebar: PR #28 open, CI running"]]),
  ];
  // The model's offers calls on those replies (the dinner one is in another thread).
  history[0]!.turns[1]!.offers = [{ make: ["Add a search box too"] }];
  history[0]!.turns[3]!.offers = [{ make: ["Find a taco recipe"] }];
  history[1]!.turns[1]!.offers = [{ make: ["Ping for review once CI is green"] }];
  const tree = topicTree(history, { now: new Date(2026, 10, 21).getTime() });
  const area = tree.areas.find((a) => a.name === "beep")!;
  const page = threadPage(area, area.threads[0]!, history, new Date(2026, 10, 21, 12));
  assert.deepEqual(page, {
    title: "beep / sidebar",
    status: "PR #28 open, CI running",
    leftOff: { key: `${history[1]!.id}#0`, day: "Today", you: "ship the sidebar PR", reply: "Opened PR #28. Should I ping for review once CI is green?" },
    unsettled: [
      { key: `${history[0]!.id}#1`, text: "Add a search box too" },
      { key: `${history[1]!.id}#1`, text: "Ping for review once CI is green" },
    ],
    timeline: [
      { key: `${history[1]!.id}#0`, day: "Today", text: "PR #28 open, CI running" },
      { key: `${history[0]!.id}#0`, day: "Yesterday", text: "layout sketched" },
    ],
  }, "the dinner offer belongs to another thread");
});

test("dig mode lists core's search hits with their day, threads and a snippet around the match, keyed to the best turn", () => {
  const history = [
    chat(10, ["the kokoro voice clicks between sentences", "Likely the buffer seam; crossfade 5 ms.", ["tilde / voice clicks: crossfade next"]]),
    chat(12, ["garden is fine", "Nice."], ["tomatoes are splitting", "Water evenly."]),
    chat(20, ["anything new on kokoro?", "Nothing since the crossfade idea."]),
  ];
  const tree = topicTree(history, { now: new Date(2026, 10, 21).getTime(), settings: { archiveDays: 5 } });
  const query = "kokoro clicks";
  const hits = digHits(searchResults(history, query, { ...PROFILES.claude, searchResults: 20 }), query, tree, history, new Date(2026, 10, 21));
  const first = hits.find((h) => h.key === `${history[0]!.id}#0`)!;
  assert.ok(first, "the turn with both words is the one to jump to");
  assert.deepEqual(first.threads, ["tilde / voice clicks"], "archived threads still name their hits");
  assert.equal(first.day, dayName(history[0]!.id, new Date(2026, 10, 21)));
  assert.deepEqual(first.snippet, { before: "the ", match: "kokoro", after: " voice clicks between sentences" });
  assert.ok(!hits.some((h) => h.key.startsWith(history[1]!.id)), "only units that match");
});

test("the last message time is the newest metered call; the welcome-back gap reads from storage, 0 is off", () => {
  assert.equal(lastMessageAt({ a: { calls: [{ at: 5 }, { at: 9 }] }, b: {}, c: { calls: [{ at: 7 }] } }), 9);
  assert.equal(lastMessageAt({ a: {} }), undefined);
  const store = (v: string | null) => ({ getItem: () => v });
  assert.equal(welcomeHours(store(null)), 8);
  assert.equal(welcomeHours(store("24")), 24);
  assert.equal(welcomeHours(store("0")), 0);
  assert.equal(welcomeHours(store("junk")), 8);
});

test("with no metered call to time the gap from, the welcome back is skipped, not guessed from the session's date", () => {
  assert.equal(welcomeFor(8, undefined, "garden / tomato soil"), undefined);
  assert.equal(welcomeFor(0, 123), undefined, "off");
  assert.deepEqual(welcomeFor(8, 123, null), { gapHours: 8, lastAt: 123 });
  assert.deepEqual(welcomeFor(8, 123, "garden / tomato soil"), { gapHours: 8, lastAt: 123, previous: "garden / tomato soil" });
  // And sendTurn with no welcome options sends none, however long ago the last session was (see chat.test.ts).
});

const memoryStore = () => {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k) };
};

test("a side-thread message resets the welcome-back gap: the later of last-sent and the last main-chat call wins", () => {
  const store = memoryStore();
  const packets = { a: { calls: [{ at: 1_000 }] } };
  assert.equal(lastSentAt(store, packets), 1_000);
  store.setItem("beep:last-sent", "5000"); // talked in a side thread since
  assert.equal(lastSentAt(store, packets), 5_000);
  assert.deepEqual(welcomeFor(8, lastSentAt(store, packets)), { gapHours: 8, lastAt: 5_000 });
  assert.equal(lastSentAt(store, { a: { calls: [{ at: 9_000 }] } }), 9_000);
  assert.equal(lastSentAt(store, {}), 5_000, "no metered call, but a saved send time");
  assert.equal(lastSentAt(memoryStore(), {}), undefined);
});

test("a lone quiet thread comes back every other welcome back: a welcome back without a wildcard clears the stored one", () => {
  const H = 3_600_000;
  const store = memoryStore();
  const tree = topicTree([day(1, ["garden / tomato soil"]), day(20, ["beep / docs"])], { now: new Date(2026, 10, 21).getTime() });
  const run = () => {
    const opts = welcomeFor(8, 0, store.getItem("beep:welcome-wildcard"))!;
    const w = welcomeBack(tree, 10 * H, opts);
    rememberWildcard(store, w);
    return w?.wildcard?.name;
  };
  assert.deepEqual([run(), run(), run(), run()], ["tomato soil", undefined, "tomato soil", undefined]);
  rememberWildcard(store, undefined); // no welcome back at all leaves it be
  assert.equal(store.getItem("beep:welcome-wildcard"), null);
});
