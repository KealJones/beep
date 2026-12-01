import { test } from "node:test";
import assert from "node:assert/strict";
import { CODE_PREFETCH_ID, messagePrompt, newTurn, sessionsOf, PREFETCH_ID, PREFETCH_NOTE, PROFILES, searchHistory, SymbolIndex, type Session } from "../src/index.ts";

const history: Session[] = [{ id: "2026/01/02", date: "2026/01/02", turns: [{ role: "user", content: "My landlord Bob fixed the boiler." }, { role: "assistant", content: "Good to hear." }] }];
// The block form (an ablation; the shipped profiles use tool calls) for the first two tests.
const profile = { ...PROFILES.claude, embedSim: undefined, packetAs: "block" as const };

test("messagePrompt sends the packet ahead of the message when it found something", () => {
  const { sent, prompt } = messagePrompt({ system: "S", history, message: "Who fixed the boiler?", sendAs: "Today: x\n\nWho fixed the boiler?", profile });
  assert.ok(sent.includes("Bob"));
  assert.equal(prompt.messages[0]!.content, `<packet>\n${sent}\n</packet>`);
  assert.equal(prompt.messages.at(-1)!.content, "Today: x\n\nWho fixed the boiler?");
});

test("messagePrompt leaves out a packet that found nothing older", () => {
  const { sent, prompt } = messagePrompt({ system: "S", history, message: "Recommend a sci-fi novel", profile });
  assert.equal(sent, "");
  assert.deepEqual(prompt.messages, [{ role: "user", content: "Recommend a sci-fi novel" }]);
});

const tools = { ...profile, packetAs: "tools" as const };

test("packetAs tools: the packet's search is a search_history call after the message, from this turn's own search", () => {
  const { sent, tokens, prompt, search, packet } = messagePrompt({ system: "S", history, message: "Who fixed the boiler?", profile: tools });
  assert.deepEqual(prompt.messages.at(-1), { role: "user", content: "Who fixed the boiler?" });
  assert.equal(prompt.messages[0]!.content, `<packet>\n${packet.head}\n\n${PREFETCH_NOTE}\n</packet>`);
  assert.doesNotMatch(String(prompt.messages[0]!.content), /Bob/);
  const [call, result] = prompt.prefetch;
  assert.deepEqual(call, { role: "assistant", content: [{ type: "tool_use", id: PREFETCH_ID, name: "search_history", input: { query: "Who fixed the boiler?" } }] });
  const output = (result!.content as { content: string }[])[0]!.content;
  assert.match(output, /Bob/);
  // Same query, same turn: the model's own call gets exactly the prefetched text, and it's the plain tool's output.
  assert.equal(search("Who fixed the boiler?"), output);
  assert.equal(search("Who fixed the boiler?"), searchHistory(history, "Who fixed the boiler?", tools));
  assert.ok(sent.includes(output) && tokens > 0);
});

test("packetAs tools: no call when the gate skips retrieval or there's nothing older, and the block form needs a tool", () => {
  assert.deepEqual(messagePrompt({ system: "S", history, message: "thanks!!", profile: tools }).prompt.prefetch, []);
  assert.deepEqual(messagePrompt({ system: "S", history: [], message: "Who fixed the boiler?", profile: tools }).prompt.prefetch, []);
  assert.deepEqual(messagePrompt({ system: "S", history, message: "Who fixed the boiler?", profile: { ...tools, maxToolRounds: 0 } }).prompt.prefetch, []);
});

test("this turn's search leaves out the turns riding along raw, the same for the prefetch and the model", () => {
  const today: Session = {
    id: "today",
    date: "2026/01/09",
    turns: [
      { role: "user", content: "The plumber Dana quoted the boiler swap." },
      { role: "assistant", content: "Noted." },
      { role: "user", content: "Ok the boiler again: Dana says Friday." },
      { role: "assistant", content: "Friday it is." },
    ],
  };
  const raw = { ...tools, rawTurns: 2, topicTokens: 0 };
  const { packet, prompt, search } = messagePrompt({ system: "S", history: [...history, today], message: "Who fixed the boiler?", profile: raw, currentSessionId: "today" });
  assert.equal(packet.recentTurns.length, 2);
  const output = (prompt.prefetch[1]!.content as { content: string }[])[0]!.content;
  assert.doesNotMatch(output, /Friday/, "turns already sent raw aren't searched");
  assert.match(output, /quoted/, "earlier turns of today still are");
  assert.equal(search("Who fixed the boiler?"), output);
});

const code = new SymbolIndex([{ path: "/home/boiler.ts", text: "export function scheduleRepair(day: string): boolean {\n  return day === \"Friday\";\n}\n" }]);

test("packetAs tools: a message naming code gets a find_code call next to the search, and running it again gives the same text", () => {
  const { prompt, code: find, codeItems, sent } = messagePrompt({ system: "S", history, message: "Who fixed the boiler, and does scheduleRepair need changing?", profile: tools, code });
  const [call, result] = prompt.prefetch;
  const uses = call!.content as unknown as { id: string; name: string; input: { query: string } }[];
  assert.deepEqual(uses.map((u) => u.name), ["search_history", "find_code"]);
  const outputs = result!.content as { tool_use_id: string; content: string }[];
  assert.deepEqual(outputs.map((o) => o.tool_use_id), [PREFETCH_ID, CODE_PREFETCH_ID]);
  assert.match(outputs[1]!.content, /\/home\/boiler\.ts:1[\s\S]*scheduleRepair\(day: string\)/);
  assert.equal(find!(uses[1]!.input.query), outputs[1]!.content);
  assert.equal(codeItems.length, 1);
  // The block has no Code section in this form: the call is the only place it comes from.
  assert.doesNotMatch(String(prompt.messages[0]!.content), /boiler\.ts/);
  assert.ok(sent.includes(outputs[1]!.content));
});

test("packetAs tools: no find_code call when the message names nothing defined, and the block form keeps its Code section", () => {
  assert.ok(!JSON.stringify(messagePrompt({ system: "S", history, message: "Who fixed the boiler?", profile: tools, code }).prompt.prefetch).includes("find_code"));
  const block = messagePrompt({ system: "S", history, message: "does scheduleRepair need changing?", profile, code });
  assert.match(block.sent, /boiler\.ts:1/);
  assert.deepEqual(block.prompt.prefetch, []);
});

test("with `now`, the newest session is current: live under 30 minutes, and after a break only its last exchange rides along", () => {
  const first = newTurn("user", "My landlord Bob fixed the boiler.", new Date("2026-11-30T09:59:00.000Z"));
  const offer = newTurn("user", "Can you draft a thank-you note to him?", new Date("2026-11-30T10:00:00.000Z"));
  const log = [
    first,
    newTurn("assistant", "Good to hear.", new Date("2026-11-30T09:59:05.000Z"), first.id),
    offer,
    newTurn("assistant", "Sure. Want me to make it funny?", new Date("2026-11-30T10:00:05.000Z"), offer.id),
  ];
  const timed = sessionsOf(log);
  const soon = messagePrompt({ system: "S", history: timed, message: "Who fixed it?", profile: tools, now: new Date("2026-11-30T10:20:00.000Z") });
  assert.equal(soon.packet.recentTurns.length, 4);
  assert.deepEqual(soon.prompt.messages.slice(-2), [{ role: "assistant", content: "Sure. Want me to make it funny?" }, { role: "user", content: "Who fixed it?" }]);
  assert.ok(!JSON.stringify(soon.prompt.messages).includes(first.id), "role and content only, never IDs and times");
  // Three hours later: the last exchange still rides along, so "go" has the offer to take up, and the model is told how old it is.
  const later = messagePrompt({ system: "S", history: timed, message: "go", profile: tools, now: new Date("2026-11-30T13:00:05.000Z") });
  assert.deepEqual(later.packet.recentTurns.map((t) => t.content), ["Can you draft a thank-you note to him?", "Sure. Want me to make it funny?"]);
  assert.equal(later.packet.resolution.status, "resolved");
  assert.match(later.block, /The last messages before this one were 3 hours ago\./);
  // The rest comes back through search.
  const asked = messagePrompt({ system: "S", history: timed, message: "Who fixed the boiler?", profile: tools, now: new Date("2026-11-30T13:00:05.000Z") });
  assert.match(asked.prefetched[0]!.result, /Bob fixed the boiler/);
  // A named session still wins, and sessions without times are never current.
  assert.equal(messagePrompt({ system: "S", history: timed, message: "x", profile: tools, currentSessionId: timed[0]!.id }).packet.recentTurns.length, 4);
  assert.equal(messagePrompt({ system: "S", history, message: "x", profile: tools, now: new Date("2026-01-02T00:10:00.000Z") }).packet.recentTurns.length, 0);
});
