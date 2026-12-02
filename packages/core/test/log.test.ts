import assert from "node:assert/strict";
import { test } from "node:test";
import { byDay, currentSession, dayOf, isTurnId, legacyTurn, mergeTurns, migrateDays, newTurn, orderLog, sessionsOf, turnId, type LogTurn } from "../src/log.ts";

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
  // Stand-in times: midnight UTC minus 14 hours, so before any real turn that local day anywhere.
  assert.equal(log[2]!.at, "2026-11-26T10:00:00.000Z");
  assert.equal(log[3]!.at, "2026-11-26T10:00:00.001Z");
  assert.equal(log[2]!.legacy, "2026/11/27 (Fri)#0");
  assert.equal(log[3]!.re, log[2]!.id);
  assert.equal(log[2]!.re, undefined);
  assert.match(log[2]!.id, /^20261126-100000000-[0-9a-z]{4}$/);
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
  assert.equal(mergeTurns(log, [...mine, ...theirs, ...theirs]).added.length, 2);
  assert.deepEqual(log.map((t) => t.content), ["one", "1", "two", "2"]);
  assert.equal(mergeTurns(log, theirs).added.length, 0);
  assert.equal(log.length, 4);
});

test("sessions split at 30-minute gaps before a message, never before a reply, and the newest one is current", () => {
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
  assert.deepEqual(currentSession(sessions, at("2026-11-30T11:49:59.000Z")), { session: sessions[1], idle: 29 * 60_000 + 59_000 });
  // After a break it's still the chat's latest context; `idle` says how old.
  assert.deepEqual(currentSession(sessions, at("2026-11-30T14:20:00.000Z")), { session: sessions[1], idle: 3 * 3_600_000 });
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

test("a turn dated after now (a clock running ahead) never makes its session current", () => {
  const desk = exchange("2026-11-30T10:00:00.000Z", "desk", "ok");
  // A phone an hour fast wrote this one.
  const phone = exchange("2026-11-30T11:10:00.000Z", "phone", "ok");
  const sessions = sessionsOf(orderLog([...desk, ...phone]));
  const now = at("2026-11-30T10:10:00.000Z");
  assert.equal(currentSession(sessions, now)!.session.turns[0]!.content, "desk");
  assert.equal(currentSession(sessions, now)!.idle, 10 * 60_000);
});

test("migrated turns sort before every real turn of their local day, in every time zone", () => {
  // The earliest real moment of Nov 27 anywhere is 00:00 in UTC+14, which is Nov 26 10:00 UTC.
  const [old] = migrateDays([{ id: "2026/11/27 (Fri)", turns: [{ role: "user", content: "old" }] }]);
  const morningInKiribati = newTurn("user", "new", at("2026-11-26T10:00:00.001Z"));
  assert.deepEqual(orderLog([morningInKiribati, old!]).map((t) => t.content), ["old", "new"]);
  // UTC+9 at 08:05 on Nov 30, right after migrating: the exchange from five minutes earlier is the current one.
  const log = orderLog([...migrateDays([{ id: "2026/11/30 (Mon)", turns: [{ role: "user", content: "old today" }, { role: "assistant", content: "x" }] }]), ...exchange("2026-11-29T23:00:00.000Z", "just now", "y")]);
  assert.equal(currentSession(sessionsOf(log), at("2026-11-29T23:05:00.000Z"))!.session.turns.at(-2)!.content, "just now");
});

test("a day id without a date is refused, so the migration has one answer", () => {
  assert.throws(() => legacyTurn("someday", 0, "user", "x"), /isn't a dated day id/);
  assert.throws(() => migrateDays([{ id: "someday", turns: [{ role: "user", content: "x" }] }]));
});

test("an old exchange an old build moved to another position is the same exchange, not a new one", () => {
  const day = "2026/11/27 (Fri)";
  const log = migrateDays([{ id: day, turns: [{ role: "user", content: "a" }, { role: "assistant", content: "1" }, { role: "user", content: "b" }, { role: "assistant", content: "2" }] }]);
  // An old build merged a pull and moved "b" after the phone's turns: same words, other index, so another stand-in time and ID.
  const moved = migrateDays([{ id: day, turns: [{ role: "user", content: "a" }, { role: "assistant", content: "1" }, { role: "user", content: "phone" }, { role: "assistant", content: "3" }, { role: "user", content: "b" }, { role: "assistant", content: "2" }] }]);
  assert.notEqual(moved[4]!.id, log[2]!.id);
  const { added, twins } = mergeTurns(log, moved);
  assert.deepEqual(added.map((t) => t.content), ["phone", "3"]);
  assert.equal(twins.get(moved[4]!.id), log[2]!.id);
  assert.deepEqual(log.map((t) => t.content), ["a", "1", "b", "2", "phone", "3"]);
});

test("a turn's voice mark rides along through ordering and merging, and a store that reads the log accepts it", () => {
  const [asked, reply] = exchange("2026-11-30T10:00:00.000Z", "call me back", "Sure.");
  asked!.voice = true;
  reply!.voice = true;
  const log: LogTurn[] = [];
  mergeTurns(log, orderLog([reply!, asked!]));
  assert.deepEqual(log.map((t) => t.voice), [true, true]);
  assert.deepEqual(JSON.parse(JSON.stringify(log))[0].voice, true);
});
