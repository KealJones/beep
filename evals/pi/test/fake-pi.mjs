#!/usr/bin/env node
// Stands in for `pi` in run.test.mjs: checks what run.mjs hands it, then prints a JSON event stream in Pi 1.1.0's
// shapes (docs/json.md, docs/message-types.md). FAKE_PI picks the script: answer (two turns, one tool call),
// loop (tool calls forever, for the turn limit), or a path to a recorded stream to replay.
import { existsSync, readFileSync } from "node:fs";

if (process.argv[2] === "--version") {
  console.log("1.1.0");
  process.exit(0);
}

const conv = JSON.parse(readFileSync("conv-26/conv.json", "utf8"));
if (Object.keys(conv).join() !== "sample_id,conversation") throw new Error(`conv.json keys: ${Object.keys(conv)}`);
if (!process.argv.includes("--mode") || !process.env.PI_CODING_AGENT_DIR) throw new Error("not run as run.mjs runs pi");
if (existsSync("conv-26/qa.json")) throw new Error("answers leaked");

const out = (e) => process.stdout.write(JSON.stringify(e) + "\n");
const usage = (input, cacheRead, cacheWrite, output) => ({ input, output, cacheRead, cacheWrite, reasoning: Math.floor(output / 2), totalTokens: input + cacheRead + cacheWrite + output, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.01 } });
const assistant = (content, stopReason, u) => ({ role: "assistant", content, api: "anthropic-messages", provider: "anthropic", model: "claude-opus-5-5", usage: u, stopReason, timestamp: Date.now() });
const toolTurn = (i) => {
  out({ type: "turn_start" });
  const m = assistant([{ type: "thinking", thinking: "look" }, { type: "toolCall", id: `t${i}`, name: "bash", arguments: { command: "grep -n support conv-26/conv.json" } }], "toolUse", usage(10, 2000, 100, 50));
  out({ type: "message_end", message: m });
  out({ type: "tool_execution_start", toolCallId: `t${i}`, toolName: "bash", args: {} });
  out({ type: "tool_execution_end", toolCallId: `t${i}`, toolName: "bash", result: { content: [{ type: "text", text: "D1:3" }] }, isError: false });
  out({ type: "turn_end", message: m, toolResults: [] });
};

const mode = process.env.FAKE_PI ?? "answer";
if (mode === "answer") {
  out({ type: "session", version: 3, id: "x", timestamp: new Date().toISOString(), cwd: process.cwd() });
  out({ type: "agent_start" });
  toolTurn(1);
  out({ type: "turn_start" });
  // A line separator inside a string must not split the record.
  out({ type: "message_update", usage: usage(0, 0, 0, 1), assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "7 May" } });
  out({ type: "message_end", message: assistant([{ type: "text", text: "7 May 2023" }], "stop", usage(20, 2100, 0, 30)) });
  out({ type: "agent_settled", aborted: false });
} else if (mode === "loop") {
  for (let i = 0; ; i++) {
    toolTurn(i);
    await new Promise((r) => setTimeout(r, 1));
  }
} else {
  process.stdout.write(readFileSync(mode));
}
