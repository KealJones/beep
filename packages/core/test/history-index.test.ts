// The history index kept between messages (history-index.ts) has to search exactly like the index the packet used to
// build from scratch on every message: same units, same order, same scores to the bit. These tests hold it to the old
// build (three fresh Bm25 indexes, kept here as the reference) while the history grows, changes, and round-trips
// through bytes, and check that a saved index that doesn't fit is thrown away rather than used.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Bm25, buildPacket, contentWords, HistoryIndex, newTurn, orderLog, sessionsOf, type LogTurn, historyIndex, historyIndexToSave, loadHistoryIndex, PROFILES, resetHistoryIndexes, splitIntoSegments, type IndexSetup, type Segment, type Session } from "../src/index.ts";
import { segmentKey } from "../src/segments.ts";
import { filler } from "./fixtures.ts";

const claude: IndexSetup = { segmentTokens: PROFILES.claude.segmentTokens, stemmer: PROFILES.claude.stemmer, gateKey: PROFILES.claude.gateKey ?? "" };
const small: IndexSetup = { segmentTokens: 40, stemmer: "porter", gateKey: "" };

/** searchUnits' index build before history-index.ts, word for word. */
function reference(history: Session[], { segmentTokens, stemmer, gateKey }: IndexSetup, currentId?: string, recentStart = 0) {
  const all = new Bm25<Segment>();
  const user = new Bm25<Segment>();
  const key = gateKey ? new Bm25<Segment>() : all;
  const length = new Map<Segment, number>();
  for (const session of history) {
    const searchable = session.id === currentId ? { ...session, turns: session.turns.slice(0, recentStart) } : session;
    for (const seg of splitIntoSegments(searchable, segmentTokens)) {
      const words = contentWords(seg.turns.map((t) => t.content).join("\n"), stemmer);
      length.set(seg, words.length);
      all.add(seg, words);
      if (key !== all) key.add(seg, contentWords(segmentKey(session, seg, gateKey, (t) => contentWords(t, stemmer)), stemmer), gateKey.includes("fulllen") ? words.length : undefined);
      user.add(seg, contentWords(seg.turns.filter((t) => t.role === "user").map((t) => t.content).join("\n"), stemmer));
    }
  }
  return { all, user, key, length: (s: Segment) => length.get(s) ?? 0 };
}

type Like = { search(w: string[]): { item: Segment; score: number; matched: string[] }[]; ceiling(w: string[]): number; idf(t: string): number };
const QUERIES = ["what did i make with the rigatoni", "cheapest way phoenix san diego gas", "flexbox cards overflowing mobile", "denver sister moving april", "vite port", "zzz nothing", "the and of", "line 7 of the long notes"];

/** Every result the three indexes give for the queries, with every number exact. */
function results(ix: { all: Like; user: Like; key: Like; length(s: Segment): number }, stemmer: IndexSetup["stemmer"]) {
  const words = QUERIES.map((q) => contentWords(q, stemmer));
  const vocab = [...new Set(words.flat()), "zucchini", "nope"];
  return (["all", "user", "key"] as const).map((k) => ({
    hits: words.map((w) => ix[k].search(w).map((h) => ({ at: `${h.item.sessionId}:${h.item.start}-${h.item.end}${h.item.partial ? "p" : ""}`, text: h.item.turns.map((t) => `${t.role}:${t.content}`).join("|"), date: h.item.date, score: h.score, matched: h.matched, length: ix.length(h.item) }))),
    ceilings: words.map((w) => ix[k].ceiling(w)),
    idf: vocab.map((t) => ix[k].idf(t)),
  }));
}

const same = (history: Session[], setup: IndexSetup, index: HistoryIndex, currentId?: string, recentStart = 0, label = "") =>
  assert.deepStrictEqual(results(index.view(history, currentId, recentStart), setup.stemmer), results(reference(history, setup, currentId, recentStart), setup.stemmer), label);

const long = (n: number) => Array.from({ length: n }, (_, i) => `line ${i} of the long notes: rigatoni flexbox denver ${i % 7}`).join("\n");
const history = (): Session[] => [
  ...structuredClone(filler),
  { id: "long", date: "2026/03/30 (Mon) 10:00", turns: [{ role: "user", content: `here are my notes\n\n${long(60)}` }, { role: "assistant", content: `Certainly! Here are some tips. ${long(30)}\n\nI hope this helps!` }] },
];

test("an index grown a session at a time, then a turn at a time, searches like a fresh build at every step", () => {
  for (const setup of [claude, small]) {
    const full = history();
    const index = new HistoryIndex(setup);
    for (let s = 1; s <= full.length; s++) same(full.slice(0, s), setup, index, undefined, 0, `${s} sessions`);
    // The newest session grows turn by turn, cut where the raw turns start, as the packet searches it.
    const grow: Session = { id: "live", date: "2026/04/01 (Wed) 09:00", turns: [] };
    const words = ["my sister priya is moving to denver", "Denver is a short flight.", `paste: ${long(25)}`, "ok and the vite port?", "Vite defaults to 5173.", "thanks"];
    for (const [i, content] of words.entries()) {
      grow.turns.push({ role: i % 2 ? "assistant" : "user", content });
      for (const cut of [Math.max(0, grow.turns.length - 1), grow.turns.length]) same([...full, grow], setup, index, "live", cut, `live turn ${i}, cut ${cut}`);
    }
  }
});

test("edits, deletes, reorders and masked turns are searched as they are now, never as they were", () => {
  const setup = claude;
  const index = new HistoryIndex(setup);
  let h = history();
  same(h, setup, index);
  h[1]!.turns[1] = { ...h[1]!.turns[1]!, content: "Flying is cheaper this week, about $59." };
  same(h, setup, index, undefined, 0, "edited turn");
  h = h.filter((s) => s.id !== "css");
  same(h, setup, index, undefined, 0, "deleted session");
  h[0]!.turns.splice(1, 1);
  same(h, setup, index, undefined, 0, "deleted turn");
  same([...h].reverse(), setup, index, undefined, 0, "other order");
  same([h[0]!, { ...h[0]! }, ...h.slice(1)], setup, index, undefined, 0, "one id twice");
  h[0] = { ...h[0]!, date: "2026/03/03 (Tue) 19:10" };
  same(h, setup, index, undefined, 0, "redated session");
  same([], setup, index, undefined, 0, "nothing");
  same(history(), setup, index, undefined, 0, "everything back");
});

test("on the turn log, a deleted turn or a pulled-in older one re-cuts only the sessions it touches", () => {
  const setup = claude;
  const at = (min: number) => new Date(Date.UTC(2026, 2, 1, 9, 0) + min * 60_000);
  // Exchanges every 10 minutes, then an hour's break, then more: two sessions.
  const said = ["rigatoni sausage zucchini dinner", "Brown the sausage first.", "cheapest way to san diego", "Driving, about 5 hours.", "flexbox cards overflowing", "Give them min-width: 0.", "priya moving to denver", "A short flight from Phoenix.", "vite port", "5173."];
  let log: LogTurn[] = said.map((text, i) => newTurn(i % 2 ? "assistant" : "user", text, at(i < 6 ? i * 5 : 90 + i * 5)));
  const index = new HistoryIndex(setup);
  const check = (label: string) => same(sessionsOf(log), setup, index, undefined, 0, label);
  check("two sessions");
  const before = index.changes;
  // A delete in the middle of the first session: only that session is cut again.
  log = log.filter((t) => t !== log[2] && t !== log[3]);
  check("a deleted exchange");
  assert.equal(index.changes - before, 1, "one session re-indexed");
  log = orderLog([...log, newTurn("user", "late note about rigatoni", at(40)), newTurn("assistant", "Noted.", at(41))]);
  check("a pull brought in older turns");
  // Without the exchange at 20 and 25 minutes, 5 to 40 is a gap of 30 minutes or more: the session splits in two.
  log = log.filter((t) => t.content !== "flexbox cards overflowing" && t.content !== "Give them min-width: 0.");
  check("a delete that splits a session");
  log = log.slice(2);
  check("the first exchange deleted: the session's id changes");
  log = [];
  check("the whole chat deleted");
});

test("an index saved and loaded searches like a fresh build, and checks each session against the history first", () => {
  for (const setup of [claude, small]) {
    const h = history();
    const built = new HistoryIndex(setup);
    built.view(h);
    const bytes = built.toBytes();
    const loaded = HistoryIndex.fromBytes(bytes)!;
    assert.ok(loaded, "it loads");
    same(h, setup, loaded, undefined, 0, "loaded");
    // A loaded session is checked by hash: one edited after the save is cut again.
    const later = HistoryIndex.fromBytes(bytes)!;
    const edited = history();
    edited[0]!.turns[0] = { ...edited[0]!.turns[0]!, content: "ok so i have penne now" };
    same(edited, setup, later, undefined, 0, "edited after saving");
    // A save from a buffer at an odd offset (fs hands those out) loads too.
    const odd = new Uint8Array(bytes.length + 1);
    odd.set(bytes, 1);
    same(h, setup, HistoryIndex.fromBytes(odd.subarray(1))!, undefined, 0, "unaligned");
  }
});

test("a saved index that's cut short, damaged or from another version is thrown away", () => {
  const index = new HistoryIndex(claude);
  index.view(history());
  const bytes = index.toBytes();
  assert.equal(HistoryIndex.fromBytes(bytes.subarray(0, bytes.length - 4)), undefined, "cut short");
  assert.equal(HistoryIndex.fromBytes(bytes.subarray(0, 100)), undefined, "cut in its header");
  const flipped = bytes.slice();
  flipped[flipped.length - 9]! ^= 1;
  assert.equal(HistoryIndex.fromBytes(flipped), undefined, "a flipped bit");
  const other = bytes.slice();
  const at = new TextDecoder("latin1").decode(bytes.subarray(0, 200)).indexOf('"stamp":"') + '"stamp":"'.length;
  other[at] = other[at] === 0x31 ? 0x32 : 0x31;
  assert.equal(HistoryIndex.fromBytes(other), undefined, "another version");
  assert.equal(HistoryIndex.fromBytes(new Uint8Array(0)), undefined, "empty");
  assert.equal(loadHistoryIndex("not bytes"), false);
  assert.equal(loadHistoryIndex(flipped), false);
});

test("the packet is the same byte for byte from a fresh index, a grown one and a loaded one", () => {
  const h = history();
  const messages = ["wait what was that pasta thing", "how much was gas to san diego again", "remind me the long notes line 7", "good morning!"];
  const build = (message: string) => buildPacket({ history: h, message, profile: PROFILES.claude, currentSessionId: "long" });
  resetHistoryIndexes();
  const fresh = messages.map((m) => (resetHistoryIndexes(), build(m)));
  resetHistoryIndexes();
  historyIndex(claude).view(h.slice(0, 2));
  const grown = messages.map(build);
  const bytes = historyIndexToSave()!;
  assert.ok(bytes, "the searched index has changes to save");
  assert.equal(historyIndexToSave(), undefined, "and none right after saving");
  resetHistoryIndexes();
  assert.ok(loadHistoryIndex(bytes));
  const loaded = messages.map(build);
  assert.deepStrictEqual(grown, fresh);
  assert.deepStrictEqual(loaded, fresh);
  resetHistoryIndexes();
});
