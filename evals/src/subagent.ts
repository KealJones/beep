// A reader backend that runs on a Claude plan instead of an API key. The harness runs as usual, but each
// model call it hasn't seen is written to a pending folder and counted as not answered yet. Subagents
// answer the pending files; their answers go in the answers folder, keyed by the same hash, and the next
// pass picks them up. The harness's prompts are byte for byte an API run's, but the subagent also reads its own system
// prompt, its model is whatever the orchestrating session spawns (the reader and judge names only key the files), and
// nothing stops it reading other files. Results are anecdotes for checking the pipeline, not measurements.

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ModelClient, ModelRequest, ModelResponse } from "./model.ts";
import { estimateTokens } from "@beep/core";

export class Pending extends Error {
  name = "Pending";
}

export class SubagentModel implements ModelClient {
  dir: string;
  constructor(dir: string) {
    this.dir = dir;
    // Each pass rewrites what it still needs, so stale prompts from earlier runs never pile up.
    rmSync(join(dir, "pending"), { recursive: true, force: true });
    mkdirSync(join(dir, "pending"), { recursive: true });
    mkdirSync(join(dir, "answers"), { recursive: true });
  }

  async complete(req: ModelRequest): Promise<ModelResponse> {
    const prompt = render(req);
    const key = `${req.purpose}-${createHash("sha256").update(req.model + prompt + (req.seed ? `#${req.seed}` : "")).digest("hex").slice(0, 16)}`;
    const answer = join(this.dir, "answers", `${key}.txt`);
    if (!existsSync(answer)) {
      writeFileSync(join(this.dir, "pending", `${key}.txt`), prompt);
      throw new Pending(`waiting on ${key}`);
    }
    const text = readFileSync(answer, "utf8").trim();
    const usage = { input: estimateTokens(prompt), output: estimateTokens(text) };
    // Each tool call is a <tool_call>{"name": ..., "input": {...}}</tool_call> line, the way render asks; text around them is the reply's text.
    const calls = canCall(req) ? [...text.matchAll(/<tool_call>\s*(\{[\s\S]*?\})\s*<\/tool_call>/g)] : [];
    if (calls.length) {
      const toolCalls = calls.map((m, i) => ({ id: `toolu_${key.slice(-12)}${i ? `_${i}` : ""}`, ...(JSON.parse(m[1]!) as { name: string; input: Record<string, unknown> }) }));
      const said = text.replace(/<tool_call>\s*\{[\s\S]*?\}\s*<\/tool_call>/g, "").trim();
      return { text: said, toolCalls, content: [...(said ? [{ type: "text" as const, text: said }] : []), ...toolCalls.map((c) => ({ type: "tool_use" as const, ...c }))], usage, latencyMs: 0 };
    }
    // Estimated, not billed: a subagent's real usage includes its own system prompt.
    return { text, toolCalls: [], content: [{ type: "text", text }], usage, latencyMs: 0 };
  }
}

const canCall = (req: ModelRequest) => !!req.tools?.length && req.toolChoice !== "none";

/** The request as one plain document a subagent reads: the system prompt, the tools it may call, then each message. */
function render(req: ModelRequest): string {
  const body = req.messages.map((m) => `[${m.role}]\n${typeof m.content === "string" ? m.content : m.content.map(block).join("\n\n")}`).join("\n\n");
  // Same bytes as before when there's nothing to call, so answers written for tool-free prompts still match.
  const tools = canCall(req)
    ? `\n\n[tools]\nYou may call these tools. Each call is one line: <tool_call>{"name": "<tool name>", "input": {<arguments>}}</tool_call>. A response can hold several calls, with your reply text around them.\n\n${req.tools!.map((t) => `${t.name}: ${t.description ?? ""}\nInput schema: ${JSON.stringify(t.input_schema)}`).join("\n\n")}`
    : "";
  return `[system]\n${req.system}${tools}\n\n${body}\n`;
}

/** Tool calls as plain lines (the packet's prefetched lookups), so a subagent reads them as a transcript, not JSON. */
function block(b: Exclude<ModelRequest["messages"][number]["content"], string>[number]): string {
  if (b.type === "text") return b.text;
  if (b.type === "tool_use") return `(called ${b.name} with ${JSON.stringify(b.input)})`;
  if (b.type === "tool_result") return `(tool result)\n${typeof b.content === "string" ? b.content : JSON.stringify(b.content)}`;
  return JSON.stringify(b);
}
