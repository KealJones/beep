import assert from "node:assert/strict";
import { test } from "node:test";
import type { Session } from "@beep/core";
import { PREFETCH_ID } from "@beep/core";
import { dayLabel, sendTurn } from "../src/chat.ts";
import { DEFAULT_PERMISSIONS } from "../src/permissions.ts";

function fakeApi(answer: string, status = 200) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetch = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    const body = status === 200 ? { content: [{ type: "text", text: answer }], stop_reason: "end_turn" } : { error: { message: "invalid x-api-key" } };
    return new Response(JSON.stringify(body), { status });
  }) as unknown as typeof globalThis.fetch;
  return { fetch, calls };
}

const now = new Date(2026, 10, 26, 12);

test("a turn sends system, packet, the message, then the packet's search as a search_history call, and saves both turns", async () => {
  const day = (d: number, user: string, assistant: string): Session => {
    const id = dayLabel(new Date(2026, 10, d, 12));
    return { id, date: id, turns: [{ role: "user", content: user }, { role: "assistant", content: assistant }] };
  };
  const history = [
    day(18, "Thinking about repainting the kitchen green.", "Sage green works well with wood."),
    day(19, "Work was rough, the build broke twice.", "Sounds exhausting."),
    day(20, "My dog Biscuit hates the vacuum.", "Poor Biscuit."),
  ];
  const api = fakeApi("Probably, yes.");
  const result = await sendTurn(history, "Does Biscuit still hate the vacuum?", { apiKey: "k", model: "claude-sonnet-5-5", now, fetch: api.fetch });

  assert.equal(api.calls.length, 1);
  const { url, init } = api.calls[0]!;
  assert.equal(url, "https://api.anthropic.com/v1/messages");
  const headers = init.headers as Record<string, string>;
  assert.equal(headers["x-api-key"], "k");
  assert.equal(headers["anthropic-dangerous-direct-browser-access"], "true");
  const body = JSON.parse(String(init.body));
  assert.equal(body.model, "claude-sonnet-5-5");
  assert.match(body.system[0].text, /Today is 2026\/11\/26 \(Thu\)/);
  assert.match(body.messages[0].content, /^<packet>[\s\S]*already ran tool calls[\s\S]*<\/packet>$/);
  assert.deepEqual(body.tools.map((t: { name: string }) => t.name), ["bash", "search_history", "find_code", "web_search", "web_fetch"]);
  assert.deepEqual(body.messages.at(-3), { role: "user", content: "Does Biscuit still hate the vacuum?" });
  assert.deepEqual(body.messages.at(-2), { role: "assistant", content: [{ type: "tool_use", id: PREFETCH_ID, name: "search_history", input: { query: "Does Biscuit still hate the vacuum?" } }] });
  const found = body.messages.at(-1).content[0];
  assert.equal(found.tool_use_id, PREFETCH_ID);
  assert.match(found.content, /Biscuit hates the vacuum/);
  // The packet shown under the message holds the call and its result.
  assert.ok(result.packet.includes(found.content));

  assert.equal(result.answer, "Probably, yes.");
  assert.equal(result.sessionId, "2026/11/26 (Thu)");
  assert.equal(result.turn, 0);
  // The trust note is off in the web chat, and a new day has no turns to send raw yet.
  assert.doesNotMatch(result.packet, /best guess/);
  assert.equal(result.rawTurns, 0);
  assert.deepEqual(history.at(-1)!.turns, [
    { role: "user", content: "Does Biscuit still hate the vacuum?" },
    { role: "assistant", content: "Probably, yes." },
  ]);
});

test("with nothing older to find, no packet is sent, only today's turns raw", async () => {
  const history: Session[] = [];
  await sendTurn(history, "hi", { apiKey: "k", model: "m", now, fetch: fakeApi("hello").fetch });
  const api = fakeApi("ok");
  const result = await sendTurn(history, "again", { apiKey: "k", model: "m", now, fetch: api.fetch });
  const { messages } = JSON.parse(String(api.calls[0]!.init.body));
  assert.deepEqual(messages.map((m: { content: string }) => m.content), ["hi", "hello", "again"]);
  assert.equal(result.packet, "");
  assert.equal(result.packetTokens, 0);
  assert.equal(result.rawTurns, 2);
  assert.equal(history.length, 1);
  assert.equal(history[0]!.turns.length, 4);
});

test("a failed call leaves history untouched and surfaces the API's message", async () => {
  const history: Session[] = [];
  await assert.rejects(sendTurn(history, "hi", { apiKey: "bad", model: "m", now, fetch: fakeApi("", 401).fetch }), /invalid x-api-key/);
  assert.deepEqual(history, []);
});

test("tool calls run and go back until the model answers", async () => {
  const replies = [
    { content: [{ type: "text", text: "Let me look." }, { type: "tool_use", id: "t1", name: "bash", input: { command: "echo 6*7 | bc > /home/n.txt; cat /home/n.txt" } }], stop_reason: "tool_use" },
    { content: [{ type: "server_tool_use", id: "s1", name: "web_search", input: { query: "answer" } }], stop_reason: "pause_turn" },
    { content: [{ type: "text", text: "It's 42." }], stop_reason: "end_turn" },
  ];
  const sent: { messages: { role: string; content: unknown }[] }[] = [];
  const fetch = (async (_url: string, init: RequestInit) => {
    sent.push(JSON.parse(String(init.body)));
    return new Response(JSON.stringify(replies[sent.length - 1]), { status: 200 });
  }) as unknown as typeof globalThis.fetch;
  const store = new Map<string, string>();
  const history: Session[] = [];
  const seen: string[] = [];
  const result = await sendTurn(history, "what's 6 times 7?", {
    apiKey: "k", model: "claude-sonnet-5-5", now, fetch,
    store: { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => void store.set(k, v) },
    onStep: (steps) => seen.push(steps.map((s) => `${s.label}${s.running ? " (running)" : ""}`).join(" | ")),
  });

  assert.equal(sent.length, 3);
  // The tool's result goes back as a user turn right after the assistant's call, whole content kept.
  assert.deepEqual(sent[1]!.messages.at(-2), { role: "assistant", content: replies[0]!.content });
  assert.deepEqual(sent[1]!.messages.at(-1), { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "42\n" }] });
  // pause_turn resends with no new user turn.
  assert.deepEqual(sent[2]!.messages.at(-1), { role: "assistant", content: replies[1]!.content });
  assert.equal(result.answer, "It's 42.");
  // Each call shows up as it starts, then settles with its output; the count goes up live.
  const bashLabel = "$ echo 6*7 | bc > /home/n.txt; cat /home/n.txt";
  assert.deepEqual(seen, [`${bashLabel} (running)`, bashLabel, `${bashLabel} | searched the web for “answer”`]);
  assert.deepEqual(result.steps[0], { label: bashLabel, output: "42\n" });
  assert.deepEqual(JSON.parse(store.get("beep:files")!), { "/home/n.txt": "42\n" });
  // Only the question and the final answer join the history.
  assert.deepEqual(history[0]!.turns.map((t) => t.content), ["what's 6 times 7?", "It's 42."]);
});

test("the model running the prefetched query again gets the same text, and today's raw turns aren't in it", async () => {
  const history: Session[] = [{ id: "2026/11/20 (Fri)", date: "2026/11/20 (Fri)", turns: [{ role: "user", content: "My dog Biscuit hates the vacuum." }, { role: "assistant", content: "Poor Biscuit." }] }];
  await sendTurn(history, "Biscuit chewed the vacuum cord today.", { apiKey: "k", model: "m", now, fetch: fakeApi("Oh no, Biscuit!").fetch });
  const query = "Does Biscuit still hate the vacuum?";
  const replies = [
    { content: [{ type: "tool_use", id: "t1", name: "search_history", input: { query } }], stop_reason: "tool_use" },
    { content: [{ type: "text", text: "Seems so." }], stop_reason: "end_turn" },
  ];
  const sent: { messages: { role: string; content: { content: string }[] }[] }[] = [];
  const fetch = (async (_url: string, init: RequestInit) => {
    sent.push(JSON.parse(String(init.body)));
    return new Response(JSON.stringify(replies[sent.length - 1]), { status: 200 });
  }) as unknown as typeof globalThis.fetch;
  await sendTurn(history, query, { apiKey: "k", model: "m", now, fetch });
  const prefetched = sent[0]!.messages.at(-1)!.content[0]!.content;
  const again = sent[1]!.messages.at(-1)!.content[0]!.content;
  assert.equal(again, prefetched);
  assert.match(prefetched, /Biscuit hates the vacuum/);
  assert.doesNotMatch(prefetched, /cord/, "today's turns ride along raw, so the search leaves them out");
});

test("when the user's settings block search_history, the search stays in the packet block", async () => {
  const history: Session[] = [{ id: "2026/11/20 (Fri)", date: "2026/11/20 (Fri)", turns: [{ role: "user", content: "My dog Biscuit hates the vacuum." }, { role: "assistant", content: "Poor Biscuit." }] }];
  const api = fakeApi("Probably.");
  const permissions = { ...DEFAULT_PERMISSIONS, tools: { search_history: "deny" as const } };
  await sendTurn(history, "Does Biscuit still hate the vacuum?", { apiKey: "k", model: "m", now, fetch: api.fetch, permissions });
  const body = JSON.parse(String(api.calls[0]!.init.body));
  assert.match(body.messages[0].content, /^<packet>[\s\S]*Biscuit hates the vacuum[\s\S]*<\/packet>$/);
  assert.ok(!JSON.stringify(body.messages).includes("tool_use"));
  assert.ok(!body.tools.some((t: { name: string }) => t.name === "search_history"));
});

test("with 0 raw turns, today's earlier turns come back through the packet's search instead", async () => {
  const history: Session[] = [];
  await sendTurn(history, "My cat Mochi loves cardboard boxes.", { apiKey: "k", model: "m", now, fetch: fakeApi("Cute!").fetch });
  const api = fakeApi("Yes.");
  const result = await sendTurn(history, "What does Mochi love?", { apiKey: "k", model: "m", now, rawTurns: 0, fetch: api.fetch });
  const { messages } = JSON.parse(String(api.calls[0]!.init.body));
  assert.equal(messages.length, 4);
  assert.match(messages.at(-1).content[0].content, /cardboard boxes/);
  assert.equal(result.rawTurns, 0);
});

test("code saved in /home comes back as a find_code call, and the model's own find_code agrees", async () => {
  const files = { "/home/boiler.ts": "export function scheduleRepair(day: string): boolean {\n  return day === \"Friday\";\n}\n" };
  const store = new Map<string, string>([["beep:files", JSON.stringify(files)]]);
  const replies = [
    { content: [{ type: "tool_use", id: "t1", name: "find_code", input: { query: "Should scheduleRepair take a Date?" } }], stop_reason: "tool_use" },
    { content: [{ type: "text", text: "Probably." }], stop_reason: "end_turn" },
  ];
  const sent: { messages: { role: string; content: { type: string; name?: string; content?: string }[] }[] }[] = [];
  const fetch = (async (_url: string, init: RequestInit) => {
    sent.push(JSON.parse(String(init.body)));
    return new Response(JSON.stringify(replies[sent.length - 1]), { status: 200 });
  }) as unknown as typeof globalThis.fetch;
  await sendTurn([], "Should scheduleRepair take a Date?", { apiKey: "k", model: "m", now, fetch, store: { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => void store.set(k, v) } });
  const [call, result] = sent[0]!.messages.slice(-2);
  assert.deepEqual(call!.content.map((b) => b.name), ["find_code"]);
  assert.match(result!.content[0]!.content!, /\/home\/boiler\.ts:1/);
  assert.equal(sent[1]!.messages.at(-1)!.content[0]!.content, result!.content[0]!.content);
});
