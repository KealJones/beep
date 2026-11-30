import assert from "node:assert/strict";
import { test } from "node:test";
import {
  byDay,
  continues,
  currentSession,
  dayOf,
  isTurnId,
  legacyTurn,
  mergeTurns,
  migrateDays,
  newTurn,
  orderLog,
  parseSpan,
  sessionsOf,
  spanKey,
  spanText,
  turnId,
  validLink,
  wholeTurn,
  type LogTurn,
} from "../src/log.ts";

const at = (iso: string) => new Date(iso);
const exchange = (iso: string, user: string, answer: string, replyIso = iso): LogTurn[] => {
  const u = newTurn("user", user, at(iso));
  return [u, newTurn("assistant", answer, at(replyIso), u.id)];
};

test("a turn ID is its UTC write time to the millisecond plus 4 base-36 characters, and sorts in write order", () => {
  const id = turnId(at("2026-11-30T14:23:05.123Z"), "k3f9");
  assert.equal(id, "20261130-142305123-k3f9");
  assert.ok(isTurnId(id));
  assert.ok(!isTurnId("2026/11/30 (Mon)#4"));
  const a = newTurn("user", "x", at("2026-11-30T14:23:05.123Z"));
  const b = newTurn("user", "x", at("2026-11-30T14:23:05.124Z"));
  assert.ok(a.id < b.id);
  assert.equal(a.at, "2026-11-30T14:23:05.123Z");
  assert.match(a.id, /^20261130-142305123-[0-9a-z]{4}$/);
  // Random tags: two turns written in the same millisecond still get different IDs.
  const same = new Set(Array.from({ length: 50 }, () => newTurn("user", "x", at("2026-11-30T14:23:05.123Z")).id));
  assert.ok(same.size > 45);
});

test("migration is deterministic, keeps the old key, links each reply to its message, and differs where content differs", () => {
  const days = [
    { id: "2026/11/27 (Fri)", date: "2026/11/27 (Fri)", turns: [{ role: "user" as const, content: "hi" }, { role: "assistant" as const, content: "hey!" }] },
    { id: "2026/11/26 (Thu)", date: "2026/11/26 (Thu)", turns: [{ role: "user" as const, content: "older" }, { role: "assistant" as const, content: "yes" }] },
  ];
  const log = migrateDays(days);
  assert.deepEqual(migrateDays(days), log, "a second browser gets the same IDs");
  assert.deepEqual(log.map((t) => t.content), ["older", "yes", "hi", "hey!"], "ordered by time, whatever the stored order");
  assert.equal(log[2]!.at, "2026-11-27T12:00:00.000Z");
  assert.equal(log[3]!.at, "2026-11-27T12:00:00.001Z");
  assert.equal(log[2]!.legacy, "2026/11/27 (Fri)#0");
  assert.equal(log[3]!.re, log[2]!.id);
  assert.equal(log[2]!.re, undefined);
  assert.match(log[2]!.id, /^20261127-120000000-[0-9a-z]{4}$/);
  // The same slot with other words is another turn.
  assert.notEqual(legacyTurn("2026/11/27 (Fri)", 0, "user", "hello").id, log[2]!.id);
  assert.equal(legacyTurn("2026/11/27 (Fri)", 0, "user", "hi").id, log[2]!.id);
  assert.equal(dayOf(log[2]!), "2026/11/27 (Fri)");
});

test("a reply stays right after its message even when another exchange overlaps it in time", () => {
  const a = exchange("2026-11-30T10:00:00.000Z", "phone question", "phone answer", "2026-11-30T10:00:30.000Z");
  const b = exchange("2026-11-30T10:00:10.000Z", "laptop question", "laptop answer", "2026-11-30T10:00:20.000Z");
  assert.deepEqual(orderLog([...b, ...a]).map((t) => t.content), ["phone question", "phone answer", "laptop question", "laptop answer"]);
});

test("merging by ID adds only what's missing, so a pull never duplicates or drops a turn", () => {
  const mine = exchange("2026-11-30T10:00:00.000Z", "one", "1");
  const theirs = exchange("2026-11-30T10:05:00.000Z", "two", "2");
  const log = [...mine];
  assert.equal(mergeTurns(log, [...mine, ...theirs, ...theirs]), 2);
  assert.deepEqual(log.map((t) => t.content), ["one", "1", "two", "2"]);
  assert.equal(mergeTurns(log, theirs), 0);
  assert.equal(log.length, 4);
});

test("sessions split at 30-minute gaps before a message, never before a reply, and the current one is under 30 minutes old", () => {
  const log = orderLog([
    ...exchange("2026-11-30T09:00:00.000Z", "morning", "hi"),
    ...exchange("2026-11-30T09:29:00.000Z", "still here", "yep"),
    // A reply that took 40 minutes stays with its message.
    ...exchange("2026-11-30T10:30:00.000Z", "long job", "done", "2026-11-30T11:10:00.000Z"),
    ...exchange("2026-11-30T11:20:00.000Z", "and then", "ok"),
  ]);
  const sessions = sessionsOf(log);
  assert.deepEqual(sessions.map((s) => s.turns.map((t) => t.content)), [["morning", "hi", "still here", "yep"], ["long job", "done", "and then", "ok"]]);
  assert.equal(sessions[0]!.id, log[0]!.id);
  assert.equal(sessions[0]!.turns[0]!.id, log[0]!.id);
  assert.equal(sessions[0]!.turns[0]!.at, "2026-11-30T09:00:00.000Z");
  assert.match(sessions[0]!.date!, /^2026\/11\/30 \(Mon\) \d\d:\d\d$/);
  assert.equal(currentSession(sessions, at("2026-11-30T11:49:59.000Z")), sessions[1]);
  assert.equal(currentSession(sessions, at("2026-11-30T11:50:00.000Z")), undefined);
  // Sessions without times (a benchmark's, side threads) are never current.
  assert.equal(currentSession([{ id: "chat-1", turns: [{ role: "user", content: "x" }] }], at("2026-11-30T11:00:00.000Z")), undefined);
});

test("a migrated day stays one session dated with its old day id", () => {
  const log = migrateDays([{ id: "2026/11/27 (Fri)", turns: [{ role: "user", content: "a" }, { role: "assistant", content: "b" }, { role: "user", content: "c" }, { role: "assistant", content: "d" }] }]);
  const sessions = sessionsOf(log);
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0]!.date, "2026/11/27 (Fri)");
});

test("days group the log for display, migrated turns under their old day", () => {
  const log = [...migrateDays([{ id: "2026/11/27 (Fri)", turns: [{ role: "user", content: "a" }] }]), newTurn("user", "b", new Date(2026, 10, 30, 15))];
  assert.deepEqual(byDay(log).map((d) => [d.day, d.turns.length]), [["2026/11/27 (Fri)", 1], ["2026/11/30 (Mon)", 1]]);
});

test("spans address a character range of one turn and round-trip as text", () => {
  const [q, a] = exchange("2026-11-30T09:00:00.000Z", "fix the deploy script, also the cat is sick", "ok");
  const log = [q!, a!];
  const span = { turn: q!.id, start: 0, end: 21 };
  assert.equal(spanText(log, span), "fix the deploy script");
  assert.equal(spanKey(span), `${q!.id}:0-21`);
  assert.deepEqual(parseSpan(spanKey(span)), span);
  assert.equal(parseSpan(`${q!.id}:5-5`), undefined, "an empty range isn't a span");
  assert.equal(parseSpan("nonsense"), undefined);
  assert.equal(spanText(log, { turn: q!.id, start: 10, end: 999 }), undefined);
  assert.equal(spanText(log, { turn: "20990101-000000000-zzzz", start: 0, end: 1 }), undefined);
  assert.equal(spanText(log, wholeTurn(q!)), q!.content);
});

test("a continues link points from a later span back to an earlier one", () => {
  const first = exchange("2026-11-30T09:00:00.000Z", "the deploy script fails on node 22", "try 22.6");
  const later = exchange("2026-11-30T15:00:00.000Z", "back to the deploy script: still failing", "hm");
  const log = orderLog([...first, ...later]);
  const link = continues({ turn: later[0]!.id, start: 0, end: 22 }, { turn: first[0]!.id, start: 0, end: 21 });
  assert.deepEqual(link, { kind: "continues", from: { turn: later[0]!.id, start: 0, end: 22 }, to: { turn: first[0]!.id, start: 0, end: 21 } });
  assert.ok(validLink(log, link));
  assert.ok(!validLink(log, continues(link.to, link.from)), "backwards");
  // Within one turn: the later part continues the earlier part, if they don't overlap.
  const t = later[0]!.id;
  assert.ok(validLink(log, continues({ turn: t, start: 23, end: 40 }, { turn: t, start: 0, end: 22 })));
  assert.ok(!validLink(log, continues({ turn: t, start: 10, end: 40 }, { turn: t, start: 0, end: 22 })));
  assert.ok(!validLink(log, continues({ turn: t, start: 0, end: 500 }, { turn: first[0]!.id, start: 0, end: 5 })), "out of range");
});
