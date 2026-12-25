// `beep` on Claude Code. Each turn is one fresh `claude -p` session: it gets Beep's system prompt and packet (the same
// messagePrompt the web chat and the evals run, rendered the way the evals' claude-cli backend renders it) in place of
// the history, does the work with Claude Code's own tools on the user's plan, and is thrown away when the turn ends.
// Nothing grows and nothing compacts: the next turn is a new session with a new packet.
//
// Wire format: stream-json both ways with `--permission-prompt-tool stdio`, the way the Agent SDK drives Claude Code.
// Permission asks arrive as control_request can_use_tool and are answered on stdin (code.claude.com/docs/en/agent-sdk/user-input).

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { callText, gistOf, splitTopics, type CallGist, type CostCall } from "@beep/core";
import { mcpReply, type McpMessage, type McpTool } from "@beep/evals/mcp";
import { renderMessages } from "@beep/evals/subagent";
import type { AgentRun, AgentTurn, Step } from "@beep/web/chat";

/** A Claude Code permission ask, as the terminal shows it. */
export interface CodeAsk {
  tool: string;
  input: Record<string, unknown>;
  /** Claude Code's own words for it, when it gave some. */
  description?: string;
  /** Rules Claude Code offers to save for "don't ask again"; none means it doesn't offer that. */
  suggestions?: unknown[];
}
/**
 * "always" sends Claude Code's suggestions back, so it saves the rule where it would have in its own prompt; `input`
 * allows with changed input (AskUserQuestion's answers go back that way).
 */
export type CodeAnswer = "yes" | "always" | "no" | { input: Record<string, unknown> };

export interface CodeOptions {
  bin?: string;
  /** Where Claude Code runs. Updated in place when the turn ends somewhere else (its Stop hook reports the cwd). */
  cwd: { dir: string };
  /** Arguments passed through to `claude` (after `--` on the command line), like --model or --permission-mode. */
  extra?: string[];
  /** Live output: the reply's text as it streams. */
  write: (text: string) => void;
  /** A tool call started (no output yet) or finished. */
  onStep: (step: Step) => void;
  approve: (ask: CodeAsk) => Promise<CodeAnswer>;
  /** The model Claude Code said it's running (its init event). */
  onModel?: (model: string) => void;
  /** The plan carried between turns: Claude Code's todo list or plan, kept here as the turn updates it. */
  plan: Plan;
  /** Beep's own tools, offered to Claude Code as the MCP server "beep" and run through `turn.tool`. */
  tools?: readonly McpTool[];
}

/** Claude Code's name for one of Beep's tools on the "beep" server. */
const MCP_PREFIX = "mcp__beep__";
/** A tool call's name as Beep knows it: Beep's own tools lose their MCP prefix. */
export const ownName = (name: string) => (name.startsWith(MCP_PREFIX) ? name.slice(MCP_PREFIX.length) : name);

/**
 * Serves `tools` to Claude Code as an MCP server over HTTP on localhost, for one turn. Each call runs in this process
 * through `call`, so it reads the same turn the packet did. The URL carries a random path, so only this turn's Claude
 * Code finds it.
 */
export async function lookupServer(tools: readonly McpTool[], call: AgentTurn["tool"]) {
  const secret = `/mcp/${randomUUID()}`;
  const handle: http.RequestListener = async (req, res) => {
    // Streamable HTTP: requests come as POSTs and are answered as JSON; no stream to open, so a GET is refused (405).
    if (req.url !== secret) return void res.writeHead(404).end();
    if (req.method !== "POST") return void res.writeHead(405, { allow: "POST" }).end();
    let body = "";
    for await (const chunk of req) body += chunk;
    let msg: McpMessage;
    try {
      msg = JSON.parse(body);
    } catch {
      return void res.writeHead(400).end();
    }
    const out = await mcpReply(msg, tools, async (name, input) => {
      const r = await call(name, input).catch((e) => ({ output: String(e?.message ?? e), isError: true }));
      return { text: r.output, isError: r.isError };
    });
    if (!out) return void res.writeHead(202).end();
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(out));
  };
  // The URL says "localhost", not 127.0.0.1: an org's MCP allowlist matches by hostname, and `http://localhost:*/*` is
  // the usual way to allow local servers. localhost can resolve to either address, so the same port listens on both.
  const v4 = http.createServer(handle);
  await new Promise<void>((r) => v4.listen(0, "127.0.0.1", r));
  const { port } = v4.address() as { port: number };
  const v6 = http.createServer(handle);
  const v6Up = await new Promise<boolean>((r) => v6.once("error", () => r(false)).listen(port, "::1", () => r(true)));
  const servers = v6Up ? [v4, v6] : [v4];
  const stop = (s: http.Server) => new Promise<void>((r) => (s.close(() => r()), s.closeAllConnections()));
  return { url: `http://localhost:${port}${secret}`, close: async () => void (await Promise.all(servers.map(stop))) };
}

/**
 * Claude Code's --mcp-config for the lookup server. alwaysLoad puts Beep's tools in the request whole: Claude Code
 * otherwise defers MCP tools behind ToolSearch, so the model reads Beep's prompt and packet naming search_history
 * without having it.
 */
export const mcpConfig = (url: string) => JSON.stringify({ mcpServers: { beep: { type: "http", url, alwaysLoad: true } } });

/** A plan in progress, as the last TodoWrite, Task tools or ExitPlanMode left it. */
export interface Plan {
  items: { id: string; text: string; status: string }[];
  text?: string;
}
const OPEN = new Set(["pending", "in_progress"]);
/** The plan as one call line for recent_calls, while anything in it is still open; undefined otherwise. */
export function planGist(plan: Plan): CallGist | undefined {
  const open = plan.items.some((i) => OPEN.has(i.status));
  if (!open && !plan.text) return undefined;
  const mark = (s: string) => (s === "completed" ? "[x]" : s === "in_progress" ? "[>]" : "[ ]");
  const items = plan.items.filter((i) => i.status !== "deleted").map((i) => `${mark(i.status)} ${i.text}`);
  return { call: "plan in progress (carried from an earlier reply)", gist: [plan.text, items.join("; ")].filter(Boolean).join(" | ") };
}

/** Folds one plan tool call into the plan. TaskCreate's id only comes back in its result, so it's applied there. */
export function updatePlan(plan: Plan, name: string, input: Record<string, unknown>, result?: unknown) {
  if (name === "TodoWrite" && Array.isArray(input.todos)) {
    plan.items = (input.todos as { content?: string; status?: string }[]).map((t, i) => ({ id: String(i), text: String(t.content ?? ""), status: String(t.status ?? "pending") }));
    plan.text = undefined;
  } else if (name === "TaskCreate") {
    const id = (result as { task?: { id?: unknown } } | undefined)?.task?.id;
    plan.items.push({ id: String(id ?? plan.items.length), text: String(input.subject ?? input.description ?? ""), status: "pending" });
  } else if (name === "TaskUpdate") {
    // The model sometimes names the id field differently.
    const id = String(input.taskId ?? input.task_id ?? input.id ?? "");
    const item = plan.items.find((i) => i.id === id);
    if (item && typeof input.status === "string") item.status = input.status;
    if (item && typeof input.subject === "string") item.text = input.subject;
  } else if (name === "ExitPlanMode" && typeof input.plan === "string") {
    plan.text = input.plan;
  }
}
export const PLAN_TOOLS = new Set(["TodoWrite", "TaskCreate", "TaskUpdate", "ExitPlanMode"]);

/** Hides a hidden topics line (core's topics.ts) from the live text: everything from `<topics` on, and any partial start of it. */
export function liveFilter(write: (s: string) => void) {
  const MARK = "<topics";
  let held = "";
  let hidden = false;
  return {
    push(text: string) {
      if (hidden) return;
      held += text;
      const at = held.indexOf(MARK);
      if (at >= 0) return (hidden = true), write(held.slice(0, at).replace(/\s+$/, "")), (held = "");
      // Keep back only a tail that could still become the marker.
      let keep = 0;
      for (let n = Math.min(MARK.length - 1, held.length); n > 0; n--) if (MARK.startsWith(held.slice(-n))) (keep = n), (n = 0);
      write(held.slice(0, held.length - keep));
      held = held.slice(held.length - keep);
    },
    /** A text block ended: what was held back was only text after all. */
    end() {
      if (!hidden && held) write(held);
      held = "";
      hidden = false;
    },
  };
}

/** A Claude Code tool call as a step, labeled the way Beep's own calls are. */
export function stepFor(tool: string, id: string, input: Record<string, unknown>): Step {
  const name = ownName(tool);
  return { tool: name, id, input, label: name === "TodoWrite" ? "updated the todo list" : callText(name === "Bash" ? "bash" : name, input) };
}

/** The argv for one turn. The system prompt goes in a file: it could pass argv's size limit. */
export function codeArgs(systemFile: string, hookFile: string, extra: string[] = [], mcpUrl?: string): string[] {
  // Stop's hook input has the session's cwd, so a turn that moved into another folder ends with Beep knowing it.
  const settings = { hooks: { Stop: [{ hooks: [{ type: "command", command: `cat > ${JSON.stringify(hookFile)}` }] }] } };
  return [
    "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--include-partial-messages",
    "--permission-prompt-tool", "stdio", "--no-session-persistence",
    "--append-system-prompt-file", systemFile, "--settings", JSON.stringify(settings),
    ...(mcpUrl ? ["--mcp-config", mcpConfig(mcpUrl)] : []),
    ...extra,
  ];
}

export const textOf = (content: unknown): string =>
  typeof content === "string" ? content : Array.isArray(content) ? content.map((b) => (b?.type === "text" ? b.text : "")).join("\n") : content === undefined ? "" : JSON.stringify(content);

/** Runs one turn on Claude Code. Throws (nothing saved) when it fails before any tool ran or the turn was stopped. */
export async function runCode(turn: AgentTurn, o: CodeOptions): Promise<AgentRun> {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "beep-code-"));
  const systemFile = path.join(tmp, "system.txt");
  const hookFile = path.join(tmp, "stop.json");
  fs.writeFileSync(systemFile, turn.system);
  const lookups = o.tools?.length ? await lookupServer(o.tools, turn.tool) : undefined;
  const bin = o.bin ?? process.env.BEEP_CLAUDE ?? "claude";
  const child = spawn(bin, codeArgs(systemFile, hookFile, o.extra, lookups?.url), { cwd: o.cwd.dir, stdio: ["pipe", "pipe", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (d) => (stderr += d));
  const exited = new Promise<number | null>((r) => child.on("close", (code) => r(code)));
  const spawnError = new Promise<never>((_, reject) => child.on("error", (e) => reject((e as NodeJS.ErrnoException).code === "ENOENT" ? new Error(`No \`${bin}\` on PATH. Install Claude Code and log in with your Claude plan, then try again.`) : e)));
  spawnError.catch(() => {});
  const send = (msg: unknown) => child.stdin.writable && child.stdin.write(JSON.stringify(msg) + "\n");
  const stop = () => child.kill("SIGINT");
  turn.signal?.addEventListener("abort", stop, { once: true });

  // The packet, recent turns, message and prefetched calls as one user message, the way the evals' claude-cli sends them.
  send({ type: "user", message: { role: "user", content: renderMessages({ messages: turn.messages } as Parameters<typeof renderMessages>[0]) }, parent_tool_use_id: null, session_id: "" });

  const steps: Step[] = [];
  const log: CallGist[] = [];
  const byMessage = new Map<string, CostCall>();
  const live = liveFilter(o.write);
  // The reply's text since its last tool call: one cut at the output cap goes on in another message, and `result` holds only the last.
  let said = "";
  let result: Record<string, unknown> | undefined;

  try {
    const lines = createInterface({ input: child.stdout });
    const reading = (async () => {
      for await (const line of lines) {
        let ev: Record<string, any>;
        try {
          ev = JSON.parse(line);
        } catch {
          continue; // Not one of its JSON lines.
        }
        const top = !ev.parent_tool_use_id;
        if (ev.type === "system" && ev.subtype === "init" && typeof ev.model === "string") o.onModel?.(ev.model);
        else if (ev.type === "stream_event" && top) {
          const e = ev.event ?? {};
          if (e.type === "content_block_delta" && e.delta?.type === "text_delta") live.push(e.delta.text ?? "");
          else if (e.type === "content_block_stop") live.end();
        } else if (ev.type === "assistant") {
          const m = ev.message ?? {};
          // One API call can arrive as several events (one per block), each with its usage: the last one counts.
          if (m.id && m.usage)
            byMessage.set(m.id, { at: Date.now(), input: m.usage.input_tokens ?? 0, output: m.usage.output_tokens ?? 0, cacheRead: m.usage.cache_read_input_tokens ?? 0, ...writesOf(m.usage), ...(top ? {} : { model: m.model ?? "subagent" }) });
          for (const b of m.content ?? []) {
            // Claude Code's own error messages aren't the reply.
            if (b.type === "text" && top && m.model !== "<synthetic>") said += b.text ?? "";
            if (b.type !== "tool_use" || !top) continue;
            said = "";
            const step: Step = { ...stepFor(b.name, b.id, b.input ?? {}), running: true };
            steps.push(step);
            o.onStep(step);
          }
        } else if (ev.type === "user" && top) {
          for (const b of ev.message?.content ?? []) {
            const step = b.type === "tool_result" ? steps.find((s) => s.id === b.tool_use_id) : undefined;
            if (!step) continue;
            delete step.running;
            step.output = textOf(b.content);
            if (b.is_error) step.isError = true;
            if (PLAN_TOOLS.has(step.tool!)) updatePlan(o.plan, step.tool!, step.input!, ev.tool_use_result);
            log.push({ call: step.label, gist: gistOf(step.output, { isError: step.isError }) });
            o.onStep(step);
          }
        } else if (ev.type === "control_request" && ev.request?.subtype === "can_use_tool") {
          const r = ev.request;
          // Beep's own tools ask (or not) through Beep's permission settings when they run, the way Beep's loop does.
          const answer = String(r.tool_name).startsWith(MCP_PREFIX) ? ("yes" as const) : await o.approve({ tool: r.tool_name, input: r.input ?? {}, description: r.description, suggestions: r.permission_suggestions }).catch(() => "no" as const);
          const response =
            answer === "no"
              ? { behavior: "deny", message: "The user said no." }
              : { behavior: "allow", updatedInput: typeof answer === "object" ? answer.input : (r.input ?? {}), ...(answer === "always" && r.permission_suggestions ? { updatedPermissions: r.permission_suggestions } : {}) };
          send({ type: "control_response", response: { subtype: "success", request_id: ev.request_id, response } });
        } else if (ev.type === "control_request") {
          // Nothing else is asked of a host that didn't sign up for it; say so rather than leave it waiting.
          send({ type: "control_response", response: { subtype: "error", request_id: ev.request_id, error: `Beep doesn't handle ${ev.request?.subtype}.` } });
        } else if (ev.type === "result") {
          result = ev;
          child.stdin.end(); // The turn is over: Claude Code exits once its input closes.
        }
      }
    })();
    await Promise.race([Promise.all([reading, exited]), spawnError]);
  } finally {
    turn.signal?.removeEventListener("abort", stop);
    live.end();
    await lookups?.close();
  }

  // Where the turn ended up, for the next turn to start in.
  try {
    const cwd = JSON.parse(fs.readFileSync(hookFile, "utf8")).cwd;
    if (typeof cwd === "string" && fs.statSync(cwd).isDirectory()) o.cwd.dir = cwd;
  } catch {
    // No Stop hook ran (stopped early, or hooks are off): stay where it was.
  }
  fs.rmSync(tmp, { recursive: true, force: true });

  if (turn.signal?.aborted) throw new Error("Stopped.");
  const calls = [...byMessage.values()];
  if (!result || result.is_error) {
    const why = String(result?.result ?? (stderr.trim() || `claude exited without a result`)).slice(0, 500);
    if (!steps.length) throw new Error(why);
    // Tools ran, so the turn is kept with where it stopped, as the web chat keeps one.
    return { answer: [splitTopics(said).reply.trim(), `(Stopped before finishing: ${why}. Tools it ran: ${steps.map((s) => s.label).join("; ")}.)`].filter(Boolean).join("\n\n"), steps, calls, log };
  }
  const plan = planGist(o.plan);
  return { answer: said.trim() || String(result.result ?? ""), steps, calls, log: plan ? [...log, plan] : log };
}

/** A call's cache writes: `cacheWrite1h` is there, even at 0, only when the API said how the writes split by TTL. */
export function writesOf(u: { cache_creation_input_tokens?: number; cache_creation?: { ephemeral_1h_input_tokens?: number } }): Pick<CostCall, "cacheWrite" | "cacheWrite1h"> {
  const all = u.cache_creation_input_tokens ?? 0;
  const hour = u.cache_creation?.ephemeral_1h_input_tokens;
  return hour === undefined ? { cacheWrite: all } : { cacheWrite: all - hour, cacheWrite1h: hour };
}

/** A turn's tokens, summed over its calls. */
export const tokensOf = (calls: CostCall[]) =>
  calls.reduce((t, c) => ({ input: t.input + c.input, cacheRead: t.cacheRead + (c.cacheRead ?? 0), cacheWrite: t.cacheWrite + (c.cacheWrite ?? 0) + (c.cacheWrite1h ?? 0), output: t.output + c.output }), { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 });
