import { test } from "node:test";
import assert from "node:assert/strict";
import { DEMO_TURNS, MAX_OUTPUT, MODEL, costOf, demoRequest, feedbackRow, startsTurn } from "../relay/demo-rules.ts";
import { DEMO_MESSAGES } from "../src/demo.ts";

test("demo requests are always Haiku, capped, and keep only the chat's own tools", () => {
  const sent = demoRequest({
    model: "claude-opus-5-5",
    max_tokens: 32000,
    system: "s",
    messages: [{ role: "user", content: "hi" }],
    tools: [{ name: "search_history", input_schema: {} }, { type: "web_search_20260209", name: "web_search" }],
    tool_choice: { type: "tool", name: "web_search" },
    metadata: { user_id: "x" },
    thinking: { type: "enabled", budget_tokens: 9999 },
  })!;
  assert.equal(sent.model, MODEL);
  assert.equal(sent.max_tokens, MAX_OUTPUT);
  assert.deepEqual(sent.tools, [{ name: "search_history", input_schema: {} }]);
  assert.equal(sent.tool_choice, undefined, "a choice naming a dropped tool goes too");
  assert.deepEqual(Object.keys(sent).sort(), ["max_tokens", "messages", "model", "system", "tools"]);
  assert.equal(demoRequest({ max_tokens: 10 }), undefined);
  assert.equal(demoRequest({ messages: [] }), undefined);
});

test("demo cost is Haiku 5.5's list price", () => {
  assert.equal(costOf({ input_tokens: 1e6 }).toFixed(2), "0.10");
  assert.equal(costOf({ output_tokens: 1e6 }).toFixed(2), "0.50");
  assert.equal(costOf({ cache_read_input_tokens: 1e6, cache_creation_input_tokens: 1e6 }).toFixed(3), "0.135");
  assert.equal(costOf(undefined), 0);
});

test("the demo chat has seven sessions, one open offer, and the diff rule in the user's own words", async () => {
  const { demoChat } = await import("../src/demo.ts");
  const { extractRules, rebuildLedger, sessionsOf } = await import("@beep/core");
  const now = new Date("2026-12-08T13:00:00Z");
  const { log, lookBack } = demoChat(now);
  const sessions = sessionsOf(log);
  assert.equal(sessions.length, 7);
  assert.deepEqual(lookBack.done, sessions.map((s) => s.id));
  for (const n of lookBack.notes) assert.ok(sessions.some((s) => s.id === n.from.sessionId && s.turns[n.from.turn]?.role === "user"), n.topic);
  assert.ok(log.some((t) => t.role === "user" && extractRules(t.content).some((r) => /diff/.test(r))));
  const [offer, ...more] = rebuildLedger(log).offers;
  assert.equal(more.length, 0);
  assert.match(offer!.text, /dark-mode fix/);
  assert.ok(!offer!.events.some((e) => ["taken", "declined", "archived", "dismissed"].includes(e.status)), JSON.stringify(offer!.events));
  assert.ok(new Date(log.at(-1)!.at) < new Date(now.getTime() - 18 * 86_400_000));
  assert.ok(log.some((t) => t.content.includes("market on the 20th")), "the fair is 12 days after Dec 8");
});

test("feedback keeps a known rating and capped text, and needs one of them", () => {
  assert.deepEqual(feedbackRow({ rating: "love", text: "  nice  ", contact: "@k", used: 3.7, version: "0.2.0", extra: 1 }), { rating: "love", text: "nice", contact: "@k", used: 3, version: "0.2.0" });
  assert.equal(feedbackRow({ rating: "<script>" })?.rating, undefined);
  assert.equal(feedbackRow({ rating: "<script>", text: "" }), undefined);
  assert.equal(feedbackRow({ text: "x".repeat(5000) })!.text.length, 2000);
  assert.equal(feedbackRow({ text: "hi", used: -4 })!.used, 0);
  assert.equal(feedbackRow(null), undefined);
});

test("a visitor's message counts once: not its tool rounds or a background call; and the server's limit is the app's", () => {
  const tools = [{ name: "bash", input_schema: {} }];
  assert.equal(startsTurn({ tools, messages: [{ role: "user", content: "<packet>" }, { role: "assistant", content: "hi" }, { role: "user", content: "show me the site" }] }), true);
  assert.equal(startsTurn({ tools, messages: [{ role: "user", content: [{ type: "text", text: "look" }, { type: "image" }] }] }), true);
  assert.equal(startsTurn({ tools, messages: [{ role: "user", content: "x" }, { role: "assistant", content: [{ type: "tool_use" }] }, { role: "user", content: [{ type: "tool_result" }] }] }), false);
  assert.equal(startsTurn({ messages: [{ role: "user", content: "gist this stretch" }] }), false);
  assert.equal(DEMO_TURNS, DEMO_MESSAGES);
});
