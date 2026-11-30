// read_registers and resolve_reference: each reads the view the packet builder read, so the tool says what the packet says.
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildPacket, LOOKUP_TOOLS, messagePrompt, PROFILES, runLookup, turnLookups, type Session, type Turn } from "../src/index.ts";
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
  const offers = section(regs, "Offers and questions");
  assert.deepEqual(offers, [
    '- "Want me to convert your old recipes too?" (said 2026/04/01 (Wed) 20:00)',
    '- "Should I draft the shopping list?" (said 2026/04/02 (Thu) 09:00)',
  ]);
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
  assert.ok(registers("offers").startsWith("Offers and questions"));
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
  assert.deepEqual(LOOKUP_TOOLS.map((t) => t.name), ["search_history", "read_registers", "resolve_reference"]);
});
