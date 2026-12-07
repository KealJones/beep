// The time-aware fallback: a message that names a time and matches nothing by its words gets a digest of that stretch.
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildPacket, DIGEST, newTurn, PROFILES, sessionsOf, timeDigest, timeWindow, type LogTurn } from "../src/index.ts";
import { filler } from "./fixtures.ts";

// Local times, so the test reads the same in any time zone: today is Wednesday, Dec 2, 10:00.
const now = new Date(2026, 11, 2, 10, 0);
const exchange = (at: Date, message: string, reply: string): LogTurn[] => {
  const asked = newTurn("user", message, at);
  return [asked, newTurn("assistant", reply, new Date(at.getTime() + 5_000), asked.id)];
};
const log = [
  ...exchange(new Date(2026, 10, 30, 20), "what's a good movie for tonight", "Try Arrival, it's a slow burn."),
  // Yesterday: a day of testing the app from the phone.
  ...exchange(new Date(2026, 11, 1, 14, 0), "save a note for pasta night: more garlic, less salt", "Noted for pasta night: more garlic, less salt."),
  ...exchange(new Date(2026, 11, 1, 14, 5), "tell me a story about a cat who runs a pasta shop", "Miso the cat opened a tiny pasta shop on a rainy street."),
  ...exchange(new Date(2026, 11, 1, 14, 10), "is phoenix hotter than tucson in june", "Yes, Phoenix runs a few degrees hotter than Tucson in June."),
  ...exchange(new Date(2026, 11, 1, 14, 12), "how far is tucson from phoenix", "About 115 miles, under two hours by car."),
];
const history = [...filler, ...sessionsOf(log)];
const message = "what were some of those convos you were using to test shit yesterday?";

test("'those convos … yesterday' with no matching words gets yesterday's digest: every test, each with its turn ID", () => {
  for (const profile of [PROFILES.claude, PROFILES.smallLocal]) {
    const p = buildPacket({ history, message, profile, now });
    assert.equal(p.segments.length, 0, "the words matched nothing");
    assert.ok(p.text.includes(DIGEST("yesterday")), p.text);
    for (const said of [/pasta night/, /cat who runs a pasta shop/, /phoenix hotter than tucson/, /tucson from phoenix/]) assert.match(p.text, said, profile.name);
    for (const t of log.slice(2).filter((t) => t.role === "assistant")) assert.ok(p.text.includes(`[${t.id.slice(-4)}]`), profile.name);
    assert.doesNotMatch(p.text, /Arrival/, "the day before isn't yesterday");
    assert.doesNotMatch(p.text, /nothing relevant found/);
    assert.ok(p.tokens <= profile.packetTokens);
  }
  // Without `now` there's no "yesterday" to place, so no digest.
  assert.ok(!buildPacket({ history, message, profile: PROFILES.claude }).text.includes("here's what you did"));
});

test("a message that names no time gets no digest", () => {
  const p = buildPacket({ history, message: "what were some of those convos you were using to test shit", profile: PROFILES.claude, now });
  assert.ok(!p.text.includes("here's what you did"));
});

test("the times a message can name", () => {
  const range = (m: string) => {
    const w = timeWindow(m, now);
    return w && [new Date(w.start).toString().slice(0, 21), new Date(w.end).toString().slice(0, 21)];
  };
  assert.deepEqual(range("what did we do yesterday"), ["Tue Dec 01 2026 00:00", "Wed Dec 02 2026 00:00"]);
  assert.deepEqual(range("that thing last night"), ["Tue Dec 01 2026 18:00", "Wed Dec 02 2026 05:00"]);
  assert.deepEqual(range("what did you find this morning"), ["Wed Dec 02 2026 00:00", "Wed Dec 02 2026 10:00"]);
  assert.deepEqual(range("earlier today you said"), ["Wed Dec 02 2026 00:00", "Wed Dec 02 2026 10:00"]);
  assert.deepEqual(range("the link from 2 hours ago"), ["Wed Dec 02 2026 07:00", "Wed Dec 02 2026 09:00"]);
  assert.deepEqual(range("what we did on Monday"), ["Mon Nov 30 2026 00:00", "Tue Dec 01 2026 00:00"]);
  assert.deepEqual(range("what we did on wednesday"), ["Wed Nov 25 2026 00:00", "Thu Nov 26 2026 00:00"], "today's weekday means last week's");
  assert.equal(range("what's the weather"), undefined);
});

test("a digest that doesn't fit keeps the oldest and says where to read on", () => {
  const busy = Array.from({ length: 40 }, (_, i) => exchange(new Date(2026, 11, 1, 9, i), `question number ${i} about something long enough to matter here`, `Answer number ${i}, with a first line that runs on for a while.`)).flat();
  const lines = timeDigest(sessionsOf(busy), timeWindow("yesterday", now)!, 400);
  assert.ok(Math.ceil(lines.join("\n").length / 3.5) <= 400);
  assert.match(lines.at(-1)!, /^- …and \d+ more \(search_history from "[^"]+" reads on\)$/);
  assert.match(lines[2]!, /^- 09:00 \[[^\]]+\] "question number 0/);
});
