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
    // A subagent stopped by safeguards gives no answer at all, so the call is left out like an API outage, not scored wrong.
    if (text === REFUSED) throw Object.assign(new Error(`${key}: the subagent was refused (safeguards)`), { outage: true });
    // Estimated, not billed: a subagent's real usage includes its own system prompt.
    return replyFrom(req, text, `toolu_${key.slice(-12)}`, { input: estimateTokens(prompt), output: estimateTokens(text) }, 0);
  }
}

/** What an answer file holds when the subagent standing in for the call was refused. */
export const REFUSED = "<refused>";

/**
 * A reply written as plain text into a ModelResponse: tool calls come back as
 * <tool_call>{"name": ..., "input": {...}}</tool_call> lines, the way render asks, every one of them (the API backend
 * returns parallel calls too; the look-back saves several notes in one reply); anything else is the answer.
 */
export function replyFrom(req: ModelRequest, text: string, id: string, usage: ModelResponse["usage"], latencyMs: number): ModelResponse {
  const calls = canCall(req)
    ? [...text.matchAll(/<tool_call>\s*(\{[\s\S]*?\})\s*<\/tool_call>/g)].flatMap((m) => {
        const c = parseCall(m[1]!);
        if (!c) console.warn(`[tool_call] unreadable, dropped: ${m[1]!.slice(0, 300)}`);
        return c && typeof c.name === "string" ? [{ name: c.name, input: (c.input ?? {}) as Record<string, unknown> }] : [];
      })
    : [];
  // Calls in Claude's own <invoke> format: the first alone, or all of them beside <tool_call> lines (a look-back mixes the two).
  const invoked = canCall(req) ? invokesOf(text) : [];
  calls.push(...(calls.length ? invoked : invoked.slice(0, 1)));
  if (calls.length) {
    const toolCalls = calls.map((c, i) => ({ id: i ? `${id}_${i}` : id, ...c }));
    return { text: "", toolCalls, content: toolCalls.map((c) => ({ type: "tool_use" as const, ...c })), usage, latencyMs };
  }
  return { text, toolCalls: [], content: [{ type: "text", text }], usage, latencyMs };
}

/** A <tool_call> line's JSON, repaired when the model left a raw newline or an unescaped quote inside a string (a gist quoting the user). */
export function parseCall(s: string): { name?: unknown; input?: unknown } | undefined {
  for (const t of [s, repairJson(s)]) {
    try {
      return JSON.parse(t);
    } catch {}
  }
  return undefined;
}

/** Escapes raw newlines and quotes inside strings: a quote counts as closing only when `:` `}` `]` or a comma and the next value comes next. */
export function repairJson(s: string): string {
  let out = "";
  let inString = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!;
    if (!inString) {
      if (ch === '"') inString = true;
      out += ch;
    } else if (ch === "\\") {
      out += ch + (s[++i] ?? "");
    } else if (ch === "\n" || ch === "\r") {
      out += "\\n";
    } else if (ch === '"') {
      const closes = /^\s*([:}\]]|$|,\s*(["{[\d-]|true\b|false\b|null\b))/.test(s.slice(i + 1));
      out += closes ? '"' : '\\"';
      if (closes) inString = false;
    } else out += ch;
  }
  return out;
}

/**
 * Calls written in Claude's own tool format (<invoke name="x"><parameter name="k">v</parameter></invoke>) instead of
 * the <tool_call> line. Values that read as JSON (arrays, numbers) are parsed.
 */
function invokesOf(text: string): { name: string; input: Record<string, unknown> }[] {
  return [...text.matchAll(/<invoke name="([^"]+)">([\s\S]*?)<\/invoke>/g)].map((m) => {
    const input: Record<string, unknown> = {};
    for (const p of m[2]!.matchAll(/<parameter name="([^"]+)">([\s\S]*?)<\/parameter>/g)) {
      const v = p[2]!;
      try {
        input[p[1]!] = /^\s*[[{\d-]/.test(v) ? JSON.parse(v) : v;
      } catch {
        input[p[1]!] = v;
      }
    }
    return { name: m[1]!, input };
  });
}

const canCall = (req: ModelRequest) => !!req.tools?.length && req.toolChoice !== "none";

/** The request as one plain document a subagent reads: the system prompt, the tools it may call, then each message. */
export function render(req: ModelRequest): string {
  return `[system]\n${renderSystem(req)}\n\n${renderMessages(req)}\n`;
}

/** The system prompt plus the tools it may call, with the <tool_call> line protocol (claude-cli sends this as its system prompt). */
export function renderSystem(req: ModelRequest): string {
  // Same bytes as before when there's nothing to call, so answers written for tool-free prompts still match.
  const tools = canCall(req)
    ? `\n\n[tools]\nYou may call these tools instead of answering, as many as you need in one reply, as the API allows. To call one, reply with this line, one line per call and nothing else: <tool_call>{"name": "<tool name>", "input": {<arguments>}}</tool_call>\n\n${req.tools!.map((t) => `${t.name}: ${t.description ?? ""}\nInput schema: ${JSON.stringify(t.input_schema)}`).join("\n\n")}`
    : "";
  return `${req.system}${tools}`;
}

/** Each message as `[role]` and its text, tool calls and results as plain lines. */
export function renderMessages(req: ModelRequest): string {
  return req.messages.map((m) => `[${m.role}]\n${typeof m.content === "string" ? m.content : m.content.map(block).join("\n\n")}`).join("\n\n");
}

/** Tool calls as plain lines (the packet's prefetched lookups), so a subagent reads them as a transcript, not JSON. */
function block(b: Exclude<ModelRequest["messages"][number]["content"], string>[number]): string {
  if (b.type === "text") return b.text;
  if (b.type === "tool_use") return `(called ${b.name} with ${JSON.stringify(b.input)})`;
  if (b.type === "tool_result") return `(tool result)\n${typeof b.content === "string" ? b.content : JSON.stringify(b.content)}`;
  return JSON.stringify(b);
}
