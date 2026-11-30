import { test } from "node:test";
import assert from "node:assert/strict";
import { messagePrompt, PREFETCH_ID, PREFETCH_NOTE, PROFILES, searchHistory, type Session } from "../src/index.ts";

const history: Session[] = [{ id: "2026/01/02", date: "2026/01/02", turns: [{ role: "user", content: "My landlord Bob fixed the boiler." }, { role: "assistant", content: "Good to hear." }] }];
const profile = { ...PROFILES.claude, embedSim: undefined };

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
