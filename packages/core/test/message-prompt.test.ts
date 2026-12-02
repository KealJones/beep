import { test } from "node:test";
import assert from "node:assert/strict";
import { dayLabel, estimateTokens, FileIndex, FILES_PREFETCH_ID, LAST_ROUND_NOTE, messagePrompt, newTurn, NO_FILES, PREFETCH_ID, PREFETCH_NOTE, PROFILES, searchFiles, searchHistory, sessionsOf, withNote, type Session } from "../src/index.ts";

const history: Session[] = [{ id: "2026/01/02", date: "2026/01/02", turns: [{ role: "user", content: "My landlord Bob fixed the boiler." }, { role: "assistant", content: "Good to hear." }] }];
// The block form (an ablation; the shipped profiles use tool calls) for the first two tests.
const profile = { ...PROFILES.claude, embedSim: undefined, packetAs: "block" as const };

test("messagePrompt sends the packet ahead of the message when it found something, and the day at the end of the system prompt", () => {
  const { sent, prompt } = messagePrompt({ system: "S", today: "2026/01/05 (Mon)", history, message: "Who fixed the boiler?", profile });
  assert.ok(sent.includes("Bob"));
  assert.equal(prompt.messages[0]!.content, `<packet>\n${sent}\n</packet>`);
  assert.equal(prompt.messages.at(-1)!.content, "Who fixed the boiler?");
  // #29's topics note follows the day line on the claude profile.
  assert.ok(prompt.system.startsWith("S\n\nToday is 2026/01/05 (Mon).\n\n"), prompt.system);
  assert.equal(messagePrompt({ system: "S", history, message: "x", profile: { ...profile, topics: false } }).prompt.system, "S");
});

test("dayLabel names a day the same way in local time and UTC", () => {
  const d = new Date(Date.UTC(2026, 10, 26, 12));
  assert.equal(dayLabel(d, true), "2026/11/26 (Thu)");
  assert.equal(dayLabel(new Date(2026, 10, 26, 12)), "2026/11/26 (Thu)");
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
  // Same query, same turn: the model's own call gets exactly the prefetched text, and it's the tool's output at this turn's budget.
  assert.equal(search("Who fixed the boiler?"), output);
  assert.equal(search("Who fixed the boiler?"), searchHistory(history, "Who fixed the boiler?", tools, undefined, { budget: packet.searchBudget }));
  assert.ok(sent.includes(output) && tokens > 0);
});

// Four chats, each holding one part of the answer: more than the old tool's top 3, all inside the packet's budget.
const wedding: Session[] = [
  ...Array.from({ length: 8 }, (_, i) => ({
    id: `f${i}`,
    date: `2023/01/1${i}`,
    turns: [{ role: "user" as const, content: `A lentil and rice recipe for dinner ${i}?` }, { role: "assistant" as const, content: "Try a lentil curry with basmati rice." }],
  })),
  ...["picked a vineyard in Sonoma as the venue", "set the date for October 14", "chose a blue dress", "booked a jazz trio as the band"].map((fact, i) => ({
    id: `w${i}`,
    date: `2023/0${i + 2}/01`,
    turns: [{ role: "user" as const, content: `For her wedding, Maria ${fact}.` }, { role: "assistant" as const, content: "Lovely wedding plans." }],
  })),
];
const ask = "Tell me the venue, date, dress and band Maria picked for her wedding";

test("packetAs tools: the prefetched result holds exactly the block's retrieved units, in the same order", () => {
  const block = messagePrompt({ system: "S", history: wedding, message: ask, profile });
  const viaTools = messagePrompt({ system: "S", history: wedding, message: ask, profile: tools });
  assert.equal(block.packet.segments.length, 4);
  assert.deepEqual(viaTools.searched!.segments, block.packet.segments);
  // The block lists units one per line under its section line; the tool returns them a blank line apart.
  const units = block.packet.text.split("Retrieved history, oldest first:\n")[1]!;
  assert.equal(viaTools.prefetched[0]!.result, units.replaceAll("\n### ", "\n\n### "));
});

test("packetAs tools: a rerun and a different query both run the turn's one retrieval, at the packet's size", () => {
  const { prefetched, search, packet } = messagePrompt({ system: "S", history: wedding, message: ask, profile: tools });
  assert.equal(search(ask), prefetched[0]!.result, "rerun: identical text");
  const other = search("Maria wedding band and dress");
  assert.equal(other, searchHistory(wedding, "Maria wedding band and dress", tools, undefined, { budget: packet.searchBudget }));
  assert.match(other, /jazz trio/);
  assert.match(other, /blue dress/);
});

test("packetAs tools: the token estimate is what's sent, the head plus the prefetched call", () => {
  const r = messagePrompt({ system: "S", history: wedding, message: ask, profile: tools });
  assert.equal(r.sent, `${r.packet.head}\n\n${PREFETCH_NOTE}\n\nsearch_history "${ask}" returned:\n${r.prefetched[0]!.result}`);
  assert.equal(r.tokens, estimateTokens(r.sent));
  for (const fact of ["Sonoma", "October 14", "blue dress", "jazz trio"]) assert.ok(r.sent.includes(fact), fact);
  assert.ok(r.tokens <= tools.packetTokens + estimateTokens(`${PREFETCH_NOTE}\n\nsearch_history "${ask}" returned:\n`));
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
  assert.equal(search("Who fixed the boiler?"), output);
  const dana = search("Dana quoted the boiler swap, says Friday");
  assert.match(dana, /quoted/, "earlier turns of today still are");
  assert.doesNotMatch(dana, /Friday it is/);
});

const files = new FileIndex([{ path: "/home/boiler.ts", text: "export function scheduleRepair(day: string): boolean {\n  return day === \"Friday\";\n}\n" }]);

test("packetAs tools: a message naming code gets a search_files call next to the search, and running it again gives the same text", () => {
  const message = "Who fixed the boiler, and does scheduleRepair need changing?";
  const { prompt, files: find, codeItems, sent } = messagePrompt({ system: "S", history, message, profile: tools, files });
  const [call, result] = prompt.prefetch;
  const uses = call!.content as unknown as { id: string; name: string; input: { query: string } }[];
  assert.deepEqual(uses.map((u) => u.name), ["search_history", "search_files"]);
  const outputs = result!.content as { tool_use_id: string; content: string }[];
  assert.deepEqual(outputs.map((o) => o.tool_use_id), [PREFETCH_ID, FILES_PREFETCH_ID]);
  assert.match(outputs[1]!.content, /\/home\/boiler\.ts:1[\s\S]*scheduleRepair\(day: string\)/);
  // The model's own call with the same query, this turn or from the plain tool, gets the same text.
  assert.equal(find(uses[1]!.input), outputs[1]!.content);
  assert.equal(searchFiles(files, { query: message }, tools), outputs[1]!.content);
  assert.equal(codeItems.length, 1);
  // The block has no Code section in this form: the call is the only place it comes from.
  assert.doesNotMatch(String(prompt.messages[0]!.content), /boiler\.ts/);
  assert.ok(sent.includes(outputs[1]!.content));
});

test("packetAs tools: no search_files call when the message names nothing defined, and the block form keeps its Code section", () => {
  const plain = messagePrompt({ system: "S", history, message: "Who fixed the boiler?", profile: tools, files });
  assert.ok(!JSON.stringify(plain.prompt.prefetch).includes("search_files"));
  // The tool is still there for the model; with no files it says so.
  assert.match(plain.files({ query: "boiler" }), /boiler\.ts/);
  assert.equal(messagePrompt({ system: "S", history, message: "Who fixed the boiler?", profile: tools }).files({ query: "boiler" }), NO_FILES);
  const block = messagePrompt({ system: "S", history, message: "does scheduleRepair need changing?", profile, files });
  assert.match(block.sent, /boiler\.ts:1/);
  assert.deepEqual(block.prompt.prefetch, []);
});

test("with `now`, the newest session is current: its last reply rides along raw, marked as old after a break", () => {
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
  assert.equal(soon.packet.recentTurns.length, 1);
  assert.deepEqual(soon.prompt.messages.slice(-2), [{ role: "assistant", content: "Sure. Want me to make it funny?" }, { role: "user", content: "Who fixed it?" }]);
  assert.ok(!JSON.stringify(soon.prompt.messages).includes(first.id), "role and content only, never IDs and times");
  // Three hours later: the last reply still rides along, the model is told how old it is, and "go" takes up its offer.
  const later = messagePrompt({ system: "S", history: timed, message: "go", profile: tools, now: new Date("2026-11-30T13:00:05.000Z") });
  assert.deepEqual(later.packet.recentTurns.map((t) => t.content), ["Sure. Want me to make it funny?"]);
  assert.equal(later.packet.resolution.status, "resolved");
  assert.match(later.block, /The last messages before this one were 3 hours ago\./);
  // The rest comes back through search.
  const asked = messagePrompt({ system: "S", history: timed, message: "Who fixed the boiler?", profile: tools, now: new Date("2026-11-30T13:00:05.000Z") });
  assert.match(asked.prefetched[0]!.result, /Bob fixed the boiler/);
  // A named session still wins, and sessions without times are never current.
  assert.equal(messagePrompt({ system: "S", history: timed, message: "x", profile: tools, currentSessionId: timed[0]!.id }).packet.recentTurns.length, 1);
  assert.equal(messagePrompt({ system: "S", history, message: "x", profile: tools, now: new Date("2026-01-02T00:10:00.000Z") }).packet.recentTurns.length, 0);
});

test("the forced last round's note asks for the answer from what was found, not a status report, and goes at the end of the last user message", () => {
  assert.match(LAST_ROUND_NOTE, /^No more tool calls this turn\. Answer the user's message now/);
  assert.match(LAST_ROUND_NOTE, /If it isn't in what you found, say so plainly/);
  // "What's left" only when the work was cut off, as one line; no "what you did, where it stands".
  assert.match(LAST_ROUND_NOTE, /Only if the work was cut off partway, add one short line at the end on what's left\.$/);
  assert.doesNotMatch(LAST_ROUND_NOTE, /what you did|where it stands/i);
  const results = [{ type: "tool_result", tool_use_id: "t1", content: "2023/04/20: my sister is moving to Denver" }];
  const sent = withNote([{ role: "user", content: "Where is my sister moving?" }, { role: "assistant", content: [] }, { role: "user", content: results }], LAST_ROUND_NOTE);
  assert.deepEqual(sent.at(-1)!.content, [...results, { type: "text", text: LAST_ROUND_NOTE }]);
});
