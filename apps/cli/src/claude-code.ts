// `beep` on Claude Code. Each turn is one fresh `claude -p` session: it gets Beep's system prompt and packet (the same
// messagePrompt the web chat and the evals run, rendered the way the evals' claude-cli backend renders it) in place of
// the history, does the work with Claude Code's own tools on the user's plan, and is thrown away when the turn ends.
// Nothing grows and nothing compacts: the next turn is a new session with a new packet.
//
// Wire format: stream-json both ways with `--permission-prompt-tool stdio`, the way the Agent SDK drives Claude Code.
// Permission asks arrive as control_request can_use_tool and are answered on stdin (code.claude.com/docs/en/agent-sdk/user-input).

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { callText, gistOf, type CallGist, type CostCall } from "@beep/core";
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
}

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
const PLAN_TOOLS = new Set(["TodoWrite", "TaskCreate", "TaskUpdate", "ExitPlanMode"]);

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

/** The argv for one turn. The system prompt goes in a file: it could pass argv's size limit. */
export function codeArgs(systemFile: string, hookFile: string, extra: string[] = []): string[] {
  // Stop's hook input has the session's cwd, so a turn that moved into another folder ends with Beep knowing it.
  const settings = { hooks: { Stop: [{ hooks: [{ type: "command", command: `cat > ${JSON.stringify(hookFile)}` }] }] } };
  return [
    "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--include-partial-messages",
    "--permission-prompt-tool", "stdio", "--no-session-persistence",
    "--append-system-prompt-file", systemFile, "--settings", JSON.stringify(settings),
    ...extra,
  ];
}

const textOf = (content: unknown): string =>
  typeof content === "string" ? content : Array.isArray(content) ? content.map((b) => (b?.type === "text" ? b.text : "")).join("\n") : content === undefined ? "" : JSON.stringify(content);

/** Runs one turn on Claude Code. Throws (nothing saved) when it fails before any tool ran or the turn was stopped. */
export async function runCode(turn: AgentTurn, o: CodeOptions): Promise<AgentRun> {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "beep-code-"));
  const systemFile = path.join(tmp, "system.txt");
  const hookFile = path.join(tmp, "stop.json");
  fs.writeFileSync(systemFile, turn.system);
  const child = spawn(o.bin ?? "claude", codeArgs(systemFile, hookFile, o.extra), { cwd: o.cwd.dir, stdio: ["pipe", "pipe", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (d) => (stderr += d));
  const exited = new Promise<number | null>((r) => child.on("close", (code) => r(code)));
  const spawnError = new Promise<never>((_, reject) => child.on("error", (e) => reject((e as NodeJS.ErrnoException).code === "ENOENT" ? new Error(`No \`${o.bin ?? "claude"}\` on PATH. Install Claude Code and log in with your Claude plan, then try again.`) : e)));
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
            byMessage.set(m.id, { at: Date.now(), input: m.usage.input_tokens ?? 0, output: m.usage.output_tokens ?? 0, cacheRead: m.usage.cache_read_input_tokens ?? 0, cacheWrite: m.usage.cache_creation_input_tokens ?? 0, ...(top ? {} : { model: m.model ?? "subagent" }) });
          for (const b of m.content ?? []) {
            if (b.type !== "tool_use" || !top) continue;
            const step: Step = { tool: b.name, id: b.id, input: b.input ?? {}, label: b.name === "TodoWrite" ? "updated the todo list" : callText(b.name === "Bash" ? "bash" : b.name, b.input ?? {}), running: true };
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
          const answer = await o.approve({ tool: r.tool_name, input: r.input ?? {}, description: r.description, suggestions: r.permission_suggestions }).catch(() => "no" as const);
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
    return { answer: `(Stopped before finishing: ${why}. Tools it ran: ${steps.map((s) => s.label).join("; ")}.)`, steps, calls, log };
  }
  const plan = planGist(o.plan);
  return { answer: String(result.result ?? ""), steps, calls, log: plan ? [...log, plan] : log };
}

/** A turn's tokens, summed over its calls. */
export const tokensOf = (calls: CostCall[]) =>
  calls.reduce((t, c) => ({ input: t.input + c.input, cacheRead: t.cacheRead + (c.cacheRead ?? 0), cacheWrite: t.cacheWrite + (c.cacheWrite ?? 0), output: t.output + c.output }), { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 });
