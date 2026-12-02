// read_registers and resolve_reference: each reads the view the packet builder read, so the tool says what the packet says.
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildPacket, estimateTokens, LOOKUP_TOOLS, rebuildLedger, messagePrompt, PROFILES, runLookup, searchHistory, turnLookups, type Session, type Turn } from "../src/index.ts";
import { CORRECTIONS, EARLIER_OFFERS, REGISTERS_CUT } from "../src/lookups.ts";
import { filler } from "./fixtures.ts";

const profile = { ...PROFILES.claude, embedSim: undefined };
const u = (content: string): Turn => ({ role: "user", content });
const a = (content: string): Turn => ({ role: "assistant", content });

const yesterday: Session = {
  id: "yesterday",
  date: "2026/04/01 (Wed) 20:00",
  turns: [
    u("From now on, always answer in metric units."),
    a("Got it. Want me to convert your old recipes too?"),
    u("the party is on March 20"),
    a("Noted, March 20."),
    u("what's the fastest way to clear a clogged drain"),
    a("Pour boiling water down it, then use a plunger."),
    u("no, that didn't work"),
    a("Then try a drain snake."),
  ],
};
const todayTurns: Turn[] = [
  u("update: the party moved to March 24"),
  a("Updated: the party is March 24."),
  u("how far is it to the venue"),
  a("It's about 12 km, roughly 15 minutes by car."),
  u("and the budget?"),
  a("The total comes to $340 for food and drinks. Should I draft the shopping list?"),
];
const today: Session = { id: "today", date: "2026/04/02 (Thu) 09:00", turns: todayTurns };
const history = [...filler, yesterday, today];
const tight = { ...profile, rawTurns: 2, topicTokens: 0 };
const input = (message: string, extra = {}) => ({ history, message, profile: tight, currentSessionId: "today", ...extra });
const section = (text: string, heading: string) => {
  const lines = text.split("\n");
  const at = lines.findIndex((l) => l.startsWith(heading));
  if (at < 0) return [];
  const out: string[] = [];
  for (const l of lines.slice(at + 1)) {
    if (!l.startsWith("- ")) break;
    out.push(l);
  }
  return out;
};

test("read_registers: rules and latest answers are the packet's own lines, muted rules left out of both", () => {
  const packet = buildPacket(input("what should I cook"));
  const regs = turnLookups(input("what should I cook")).registers();
  const rules = section(packet.head, "Standing rules");
  assert.equal(rules.length, 1);
  assert.deepEqual(section(regs, "Standing rules"), rules);
  const answers = section(packet.head, "Your latest answers");
  assert.ok(answers.length > 0);
  assert.deepEqual(section(regs, "Your latest answers"), answers);

  const muted = { mutedRules: ["From now on, always answer in metric units."] };
  assert.deepEqual(section(buildPacket(input("what should I cook", muted)).head, "Standing rules"), []);
  assert.deepEqual(section(turnLookups(input("what should I cook", muted)).registers("rules"), "Standing rules"), ["- none"]);
});

test("read_registers: open offers with when they were made, the result 'it' reads, rejections and updates", () => {
  const regs = turnLookups(input("what should I cook")).registers();
  // The latest reply's offers are the ones the resolver takes up; yesterday's sit apart, labeled as not taken up by "go".
  assert.deepEqual(section(regs, "Open offers and questions from your latest reply"), ['- "Should I draft the shopping list?" (said 2026/04/02 (Thu) 09:00, newest reply)']);
  // Yesterday's offer went unanswered at two breaks, so silence archived it (the offers ledger): it isn't listed as open.
  assert.deepEqual(section(regs, "Still open from earlier replies"), []);
  // The headline the tool names is the number the packet's resolver reads for "it".
  const packet = buildPacket(input("double it"));
  assert.equal(packet.resolution.status, "resolved");
  assert.match(section(regs, "Numbers in your recent replies")[0]!, new RegExp(`^- headline \\${(packet.resolution as { referent: string }).referent} `));
  const corrections = section(regs, "Answers the user rejected");
  assert.ok(corrections.some((l) => /^- Rejected: your reply "Pour boiling water down it, then use a plunger\." \(said 2026\/04\/01 .*\)\. The user said: "no, that didn't work"/.test(l)));
  assert.ok(corrections.some((l) => /^- Updated: "update: the party moved to March 24" \(said 2026\/04\/02 .*\) changes "the party is on March 20"/.test(l)));
  // The packet's search hides the same rejected reply.
  assert.match(turnLookups(input("clogged drain")).search("clogged drain plunger"), /\[an answer the user rejected, left out\]/);
});

test("read_registers: one kind on its own, an unknown kind says which exist", () => {
  const { registers } = turnLookups(input("hi there"));
  assert.ok(registers("offers").startsWith("Open offers and questions from your latest reply"));
  assert.ok(!registers("offers").includes("Standing rules"));
  assert.match(registers("moods"), /No register called "moods"\. Kinds: rules, offers, results, corrections, answers\./);
  assert.match(turnLookups({ history: [], message: "hi", profile }).registers(), /Standing rules from the user, word for word:\n- none/);
});

test("resolve_reference: on the current message it gives the packet's own line", () => {
  for (const message of ["go", "double it", "now do all that"]) {
    const packet = buildPacket(input(message));
    const line = turnLookups(input(message)).resolve().split("\n")[0]!;
    assert.ok(packet.head.includes(line), `${message}: ${line}`);
  }
  assert.match(turnLookups(input("go")).resolve(), /^Reference resolved: 'go' takes up your offer: "Should I draft the shopping list\?"\.\nSearch query: "go Should I draft/);
});

test("resolve_reference: unsure says so, a plain message has nothing to resolve, and any message can be checked", () => {
  const two: Session = { ...today, turns: [u("plan my saturday"), a("Want me to book the 10am climbing slot? I can also find a lunch spot near the gym.")] };
  const both = { history: [...filler, two], message: "yes", profile, currentSessionId: "today" };
  const out = turnLookups(both).resolve();
  assert.match(out, /^Reference unclear: 'yes' could take up 1\) "Want me to book/);
  assert.ok(buildPacket(both).head.includes(out.split("\n")[0]!));
  const { resolve } = turnLookups(input("what's a good name for a cat"));
  assert.equal(resolve(), `Nothing to resolve: "what's a good name for a cat" doesn't lean on an offer, an earlier number or a list.`);
  // Checking another message reads it against the same turn.
  assert.equal(resolve("go"), turnLookups(input("go")).resolve());
});

test("messagePrompt hands back this turn's lookups, and a rerun in the same turn returns identical text", () => {
  const turn = messagePrompt({ system: "S", ...input("go") });
  const fresh = turnLookups(input("go"));
  assert.equal(turn.registers(), fresh.registers());
  assert.equal(turn.registers(), turn.registers());
  assert.equal(turn.resolve(), fresh.resolve());
  assert.equal(turn.search("party venue"), fresh.search("party venue"));
  assert.equal(runLookup("read_registers", { kind: "rules" }, turn), turn.registers("rules"));
  assert.equal(runLookup("resolve_reference", {}, turn), turn.resolve());
  assert.equal(runLookup("resolve_reference", { message: "double it" }, turn), turn.resolve("double it"));
  assert.equal(runLookup("search_history", { query: "party" }, turn), turn.search("party"));
  assert.equal(runLookup("bash", { command: "ls" }, turn), undefined);
  assert.equal(runLookup("recall", { gaps: ["party"] }, turn), turn.recall(["party"]));
  assert.deepEqual(LOOKUP_TOOLS.map((t) => t.name), ["search_history", "recall", "read_registers", "resolve_reference"]);
});

// Review of PR #24, finding 1: the registers must list as taken up by "go" exactly what the packet resolves it to.
// Since the offers ledger, that's the latest reply with offers still open, from any day: here Monday's.
test("read_registers: the offer 'go' takes up is listed as such, even from an earlier day", () => {
  const monday: Session = { id: "monday", date: "2026/04/06 (Mon) 18:00", turns: [u("the deploy is red again"), a("Found it, a missing env var. Want me to push the fix to main?")] };
  const tuesday: Session = { id: "tuesday", date: "2026/04/07 (Tue) 09:00", turns: [u("can you pick a font for the slides"), a("Inter, at 28pt for body text.")] };
  const go = { history: [monday, tuesday], message: "go", profile, currentSessionId: "tuesday" };
  assert.equal(buildPacket(go).resolution.status, "resolved");
  const offers = turnLookups(go).registers("offers");
  assert.deepEqual(section(offers, "Open offers and questions from your latest reply"), ['- "Want me to push the fix to main?" (said 2026/04/06 (Mon) 18:00, newest reply)']);
  assert.deepEqual(section(offers, "Still open from earlier replies"), []);
  assert.match(turnLookups(go).resolve(), /takes up your offer: "Want me to push the fix to main\?"/);
});

// Finding 2: offers and corrections had no cap, so a year of ignored offers made one call bigger than the context window.
test("read_registers: a year of ignored offers and rejections stays capped and under the packet's budget", () => {
  const year: Session[] = Array.from({ length: 365 }, (_, i) => ({
    id: `d${i}`,
    date: `2025/${String(1 + Math.floor(i / 31)).padStart(2, "0")}/${String(1 + (i % 28)).padStart(2, "0")} day ${i}`,
    // Each offer its own words: the ledger counts an offer made again in the same words as one.
    turns: [u(`question ${i}`), a(`Answer ${i}. Want me to write up note ${i}?`), u("no, that's wrong"), a(`Sorry. Should I try idea${i} with tool${i}?`)],
  }));
  // Kept, so silence never archives them: a year of offers still open.
  const kept = rebuildLedger(year, year.map((s) => ({ id: `${s.id}#3/0`, status: "kept" as const, after: `${s.id}#3` })));
  const day = { history: year, message: "what now", profile, currentSessionId: "d364", offers: kept };
  const all = turnLookups(day).registers();
  assert.ok(estimateTokens(all) <= profile.packetTokens, `${estimateTokens(all)} tokens`);
  const earlier = section(all, "Still open from earlier replies");
  assert.equal(earlier.length, EARLIER_OFFERS + 1);
  assert.match(earlier[0]!, /idea363 /, "newest first");
  assert.equal(earlier.at(-1), `- ${364 - EARLIER_OFFERS} older not shown`);
  const corrections = section(all, "Answers the user rejected");
  assert.equal(corrections.length, CORRECTIONS + 1);
  assert.match(corrections[0]!, /Answer 364\./, "newest first");
  // Anything past the budget is cut at a whole line and says so.
  const rules: Session = { id: "rules", date: "2025/01/01", turns: Array.from({ length: 2000 }, (_, i) => u(`Always label chart ${i} with its units and source.`)) };
  const many = turnLookups({ history: [rules], message: "hi", profile }).registers();
  assert.ok(estimateTokens(many) <= profile.packetTokens);
  assert.ok(many.endsWith(REGISTERS_CUT));
});

// Finding 3: the turn view (a pass of buildRegisters over the whole history) was built twice a turn.
test("messagePrompt reads the history no more often than its packet and its search do on their own", () => {
  let passes = 0;
  const counted = (sessions: Session[]) =>
    new Proxy(sessions, { get: (t, k, r) => (k === Symbol.iterator && passes++, Reflect.get(t, k, r)) });
  const tools = { ...tight, packetAs: "tools" as const };
  const plain = { history: counted(history), message: "how far is the venue", profile: tools, currentSessionId: "today" };
  const count = (run: () => unknown) => ((passes = 0), run(), passes);
  const packet = buildPacket(plain);
  const skip = { sessionId: "today", from: today.turns.length - packet.recentTurns.length };
  const alone = count(() => buildPacket(plain)) + count(() => searchHistory(plain.history, "how far is the venue", tools, undefined, { skip, budget: packet.searchBudget }));
  const turn = messagePrompt({ system: "S", ...plain });
  assert.equal(turn.prefetched.length, 1, "the search ran");
  assert.equal(count(() => messagePrompt({ system: "S", ...plain })), alone);
});
