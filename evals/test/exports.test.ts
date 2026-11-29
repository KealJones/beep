import { test } from "node:test";
import assert from "node:assert/strict";
import { chatsOf } from "../src/exports.ts";
import { pick } from "../loop/pick-chats.ts";

test("Claude and ChatGPT exports read into the same turns, tool traffic counted but not shown", () => {
  const [claude] = chatsOf([{ uuid: "c", name: "rent", created_at: "2026-11-01T00:00:00Z", chat_messages: [
    { sender: "human", content: [{ type: "text", text: "what's 60% of 2900" }], created_at: "2026-11-01T00:00:01Z" },
    { sender: "assistant", text: "This block is not supported", content: [{ type: "tool_use", input: { x: "y".repeat(400) } }, { type: "text", text: "$1,740." }], created_at: "2026-11-01T00:00:02Z" },
  ] }]);
  assert.deepEqual(claude!.turns.map((t) => t.content), ["what's 60% of 2900", "$1,740."]);
  assert.ok(claude!.contextTokens![1]! > 50, "the tool call's size counts toward context");
  // ChatGPT: the shown thread is current_node back to the root; the other branch and the hidden system message drop.
  const [gpt] = chatsOf([{ id: "g", title: "t", create_time: 1, current_node: "b", mapping: {
    root: { parent: null, message: { author: { role: "system" }, content: { content_type: "text", parts: ["sys"] } } },
    a: { parent: "root", message: { author: { role: "user" }, content: { content_type: "text", parts: ["hi"] } } },
    old: { parent: "a", message: { author: { role: "assistant" }, content: { content_type: "text", parts: ["first try"] } } },
    b: { parent: "a", message: { author: { role: "assistant" }, content: { content_type: "text", parts: ["second try"] } } },
  } }]);
  assert.deepEqual(gpt!.turns.map((t) => `${t.role}: ${t.content}`), ["user: hi", "assistant: second try"]);
});

test("a chat is picked when it passes the window or you said it lost context", () => {
  const chat = (id: string, sizes: number[], said = "ok") => ({ source: "claude" as const, id, title: id, created: "", turns: sizes.map((_, i) => ({ role: i % 2 ? ("assistant" as const) : ("user" as const), content: i === 2 ? said : "x" })), contextTokens: sizes });
  const picked = pick([chat("short", [10, 10, 10]), chat("long", [100, 100, 100]), chat("said", [1, 1, 1], "did this chat get compacted?")], 250);
  assert.deepEqual(picked.map((p) => [p.id, p.compactedAt, p.noticed]), [["said", undefined, [2]], ["long", 2, []]]);
});
