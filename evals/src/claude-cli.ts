// A backend that runs on a Claude plan through Claude Code's CLI (`claude -p`) instead of API credits. Each call is one
// `claude -p` run in an empty folder: the system prompt and tool list the way subagent.ts renders them (tools as the
// <tool_call> line protocol, since Claude Code's own tools are off), the messages on stdin. Claude Code reports the
// tokens it used per model and its own cost estimate, so a run on the plan still prices out at list prices.
//
// Not --bare: its help says it reads only ANTHROPIC_API_KEY, never the plan's login.

import { spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { costOf, type Usage } from "@beep/core";
import type { ModelClient, ModelRequest, ModelResponse } from "./model.ts";
import { renderMessages, renderSystem, replyFrom } from "./subagent.ts";

/** What one `claude -p` run reported. Tokens are summed over every model it called; `cost` prices each at list price. */
export interface ClaudeResult {
  text: string;
  isError: boolean;
  sessionId: string;
  usage: Required<Pick<Usage, "input" | "output" | "cacheRead" | "cacheWrite" | "cacheWrite1h">>;
  /** List price of the tokens, per model (core's costOf). */
  cost: number;
  /** Claude Code's own estimate (total_cost_usd). */
  reportedCost: number;
  /** Per-model usage as Claude Code reported it (modelUsage). */
  models: Record<string, ModelUsage>;
  durationMs: number;
  apiErrorStatus?: number | null;
  terminalReason?: string;
  /** compact_boundary events in a stream-json run (always 0 for --output-format json, which prints only the result). */
  compactions: number;
  /** tool_use blocks the model wrote in a stream-json run (0 for --output-format json). */
  toolUses: number;
}

/** Claude Code's ModelUsage (code.claude.com/docs/en/agent-sdk/typescript#modelusage). */
export interface ModelUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheCreationInputTokens: number;
  cacheCreationEphemeral1hInputTokens?: number;
  costUSD: number;
  canonicalModel?: string;
}

/** The plan's login or the binary is missing: no later call can work, so the run stops instead of scoring every answer wrong. */
export class ClaudeCliFatal extends Error {
  name = "ClaudeCliFatal";
}

/** A usage limit, overload or API error on the plan's side: an outage (model.ts isOutage), not a wrong answer. */
export class ClaudeCliOutage extends Error {
  name = "ClaudeCliOutage";
  outage = true;
  status?: number;
  constructor(message: string, status?: number) {
    super(message);
    this.status = status ?? undefined;
  }
}

export const NOT_INSTALLED = "No `claude` on PATH. Install Claude Code (code.claude.com/docs/en/setup), run `claude` once and log in with your Claude plan, then run this again.";
export const NOT_LOGGED_IN = "Claude Code isn't logged in to a Claude plan. Run `claude` once, log in (/login), then run this again. Nothing was charged.";

const LOGIN = /authenticat|not logged in|log ?in|\/login|credential|invalid api key|oauth/i;
const LIMIT = /usage limit|rate limit|limit reached|overloaded|quota/i;

/** Reads `claude -p` output: one JSON result (--output-format json) or JSON lines ending in one (stream-json). */
/**
 * Every top-level JSON object in the output, wherever it sits: one per line (stream-json), one over several lines
 * (json), or several on one line with other text around them (some builds print a notice object before the result).
 */
function jsonObjects(text: string): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  let depth = 0, start = -1, inString = false, escaped = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (c === "\\") escaped = true;
      else if (c === '"') inString = false;
    } else if (c === '"' && depth > 0) inString = true;
    else if (c === "{") {
      if (depth++ === 0) start = i;
    } else if (c === "}" && depth > 0 && --depth === 0) {
      try {
        out.push(JSON.parse(text.slice(start, i + 1)));
      } catch {
        // Not JSON after all (braces in plain text): skip it.
      }
    }
  }
  return out;
}

export function parseResult(stdout: string): ClaudeResult {
  const events = jsonObjects(stdout);
  const r = events.findLast((e) => e.type === "result");
  if (!r) throw new Error(`claude printed no result: ${stdout.slice(0, 200)}`);
  const models = (r.modelUsage ?? {}) as Record<string, ModelUsage>;
  const u = (r.usage ?? {}) as Record<string, number>;
  const per = Object.entries(models).map(([model, m]) => {
    const write1h = m.cacheCreationEphemeral1hInputTokens ?? 0;
    return { model: m.canonicalModel ?? model, usage: { input: m.inputTokens ?? 0, output: m.outputTokens ?? 0, cacheRead: m.cacheReadInputTokens ?? 0, cacheWrite: (m.cacheCreationInputTokens ?? 0) - write1h, cacheWrite1h: write1h } };
  });
  // No modelUsage (an early failure): the main loop's usage is all there is.
  if (!per.length) per.push({ model: "", usage: { input: u.input_tokens ?? 0, output: u.output_tokens ?? 0, cacheRead: u.cache_read_input_tokens ?? 0, cacheWrite: u.cache_creation_input_tokens ?? 0, cacheWrite1h: 0 } });
  const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0 };
  for (const p of per) for (const k of Object.keys(usage) as (keyof typeof usage)[]) usage[k] += p.usage[k];
  // With stream-json, the reply is every assistant text since its last tool call: when an answer runs past the output
  // cap, Claude Code carries on in another message and `result` holds only that last piece.
  let streamed: string | undefined;
  for (const e of events) {
    const content = e.type === "assistant" ? ((e.message as { content?: { type: string; text?: string }[] } | undefined)?.content ?? []) : [];
    for (const b of content) {
      if (b.type === "tool_use") streamed = "";
      else if (b.type === "text") streamed = (streamed ?? "") + (b.text ?? "");
    }
  }
  return {
    text: (streamed?.trim() || String(r.result ?? "")).trim(),
    isError: r.is_error === true || (typeof r.subtype === "string" && r.subtype !== "success"),
    sessionId: String(r.session_id ?? ""),
    usage,
    cost: per.reduce((c, p) => c + (p.model ? costOf(p.model, p.usage) : 0), 0),
    reportedCost: Number(r.total_cost_usd ?? 0),
    models,
    durationMs: Number(r.duration_ms ?? 0),
    apiErrorStatus: (r.api_error_status as number | null | undefined) ?? undefined,
    terminalReason: r.terminal_reason as string | undefined,
    compactions: events.filter((e) => e.type === "system" && e.subtype === "compact_boundary").length,
    toolUses: events.reduce((n, e) => n + (e.type === "assistant" ? ((e.message as { content?: { type: string }[] } | undefined)?.content ?? []).filter((b) => b.type === "tool_use").length : 0), 0),
  };
}

/** Throws the right error for a failed result: fatal for a missing login, an outage for limits and API errors. */
export function checkResult(r: ClaudeResult, stderr = ""): ClaudeResult {
  if (!r.isError) return r;
  const said = `${r.text} ${stderr}`.slice(0, 400).trim();
  if (LOGIN.test(said)) throw new ClaudeCliFatal(`${NOT_LOGGED_IN} (claude said: ${said})`);
  if (LIMIT.test(said) || r.terminalReason === "api_error" || r.terminalReason === "prompt_too_long" || (r.apiErrorStatus ?? 0) >= 400)
    // A prompt past the window says nothing about the answer either (model.ts isOutage treats it the same).
    throw new ClaudeCliOutage(`claude -p failed: ${said}`, r.apiErrorStatus ?? (r.terminalReason === "prompt_too_long" ? 400 : 503));
  throw new Error(`claude -p failed: ${said}`);
}

export interface Spawned {
  stdout: string;
  stderr: string;
  code: number | null;
}

/** Runs `claude` with `args`, `input` on stdin (a 500K-token history doesn't fit in argv), in `cwd`. */
export function runClaude(args: string[], o: { input: string; cwd: string; env?: Record<string, string>; bin?: string }): Promise<Spawned> {
  return new Promise((resolve, reject) => {
    // No API key in the child's environment: with one set, `claude -p` could bill it instead of using the plan.
    const { ANTHROPIC_API_KEY: _key, ...env } = process.env;
    const child = spawn(o.bin ?? "claude", args, { cwd: o.cwd, env: { ...env, ...o.env }, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", (e: NodeJS.ErrnoException) => reject(e.code === "ENOENT" ? new ClaudeCliFatal(NOT_INSTALLED) : e));
    child.on("close", (code) => resolve({ stdout, stderr, code }));
    // A child that exits before reading all of stdin (a bad flag) shouldn't crash the run with EPIPE.
    child.stdin.on("error", () => {});
    child.stdin.end(o.input);
  });
}

/** Runs one call and reads its result, with the errors sorted into fatal, outage and plain failure. */
export async function claudeOnce(args: string[], o: { input: string; cwd: string; env?: Record<string, string>; bin?: string }): Promise<ClaudeResult> {
  const out = await runClaude(args, o);
  let result: ClaudeResult;
  try {
    result = parseResult(out.stdout);
  } catch (e) {
    const said = `${out.stderr} ${out.stdout}`.slice(0, 400).trim();
    if (LOGIN.test(said)) throw new ClaudeCliFatal(`${NOT_LOGGED_IN} (claude said: ${said})`);
    throw new Error(`claude exited ${out.code} without a result: ${said || (e as Error).message}`);
  }
  return checkResult(result, out.stderr);
}

/**
 * Settings every call shares: no CLAUDE.md (yours would land in every prompt) and no auto memory, through the
 * documented environment variables (code.claude.com/docs/en/env-vars).
 */
export const QUIET_ENV = { CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1", CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" };

/** The harness's reader, summarizer and judge on `claude -p`. One call at a time unless the run asks for more. */
export class ClaudeCliModel implements ModelClient {
  bin: string;
  /** An empty folder, so no CLAUDE.md, project settings or .mcp.json are found. */
  cwd: string;
  private files: string;
  /** Set once the plan's login or the binary turns out missing: every later call fails at once, for free. */
  fatal?: ClaudeCliFatal;

  constructor(o: { bin?: string } = {}) {
    this.bin = o.bin ?? "claude";
    this.cwd = realpathSync(mkdtempSync(join(tmpdir(), "beep-claude-cwd-")));
    this.files = mkdtempSync(join(tmpdir(), "beep-claude-prompts-"));
  }

  /** The argv for one request; the system prompt goes in a file, since a long one could pass argv's size limit. */
  args(req: ModelRequest, systemFile: string): string[] {
    return ["-p", "--output-format", "json", "--model", req.model, "--system-prompt-file", systemFile, "--tools", "", "--strict-mcp-config", "--no-session-persistence", ...(req.effort ? ["--effort", req.effort] : [])];
  }

  /**
   * Full-arm transcripts sent as session turns, by model, system prompt and transcript: made once, forked per question.
   * `total` is Claude Code's running total at the end (a fork starts from it); `own` is what the turns themselves sent.
   */
  private sessions = new Map<string, Promise<{ sessionId: string; total: ClaudeResult; own: Spent }>>();

  async complete(req: ModelRequest): Promise<ModelResponse> {
    if (this.fatal) throw this.fatal;
    const systemFile = join(this.files, `${process.pid}-${Math.random().toString(36).slice(2)}.txt`);
    writeFileSync(systemFile, renderSystem(req));
    const started = Date.now();
    const env = { ...QUIET_ENV, CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(req.maxTokens) };
    try {
      let args = this.args(req, systemFile);
      let input = renderMessages(req);
      let ingest: Spent | undefined;
      let forkedFrom: ClaudeResult | undefined;
      const head = req.messages[0];
      const prefix = req.cachePrefix;
      // The full arm: its transcript goes in once, in chat-sized turns of a saved session, and each question resumes it on
      // a fork that isn't saved. As one fresh message per question, the cache mark sat at a different end every time, so
      // each question rewrote the whole history (100K pilot: ~294K tokens of cache writes a question, $2.37 instead of
      // ~$0.15). As one turn, Claude Code counted a 529K-token transcript as ~1M and refused it (500K, conversation 7).
      if (prefix && head?.role === "user" && typeof head.content === "string" && head.content.startsWith(prefix)) {
        const key = createHash("sha256").update(`${req.model}\n${renderSystem(req)}\n${prefix}`).digest("hex");
        let made = this.sessions.get(key);
        if (!made) {
          const id = randomUUID();
          const saved = args.filter((a) => a !== "--no-session-persistence");
          made = (async () => {
            const turns = transcriptTurns(prefix);
            let total: ClaudeResult | undefined;
            let own: Spent = NOTHING;
            for (const [i, piece] of turns.entries()) {
              const turnArgs = [...saved, ...(i ? ["--resume", id] : ["--session-id", id]), ...NO_COMPACT];
              const content = piece + (i === turns.length - 1 ? TRANSCRIPT_ASK : MORE_ASK);
              const r = await claudeOnce(turnArgs, { input: renderMessages({ ...req, messages: [{ role: "user", content }] }), cwd: this.cwd, bin: this.bin, env: { ...env, CLAUDE_CODE_MAX_OUTPUT_TOKENS: "1000" } });
              own = plus(own, since(r, total));
              total = r;
            }
            return { sessionId: id, total: total!, own };
          })();
          this.sessions.set(key, made);
          made.catch(() => this.sessions.delete(key));
          // Its cost goes with the question that made it, so a run counts it once.
          ingest = (await made).own;
        }
        const session = await made;
        forkedFrom = session.total;
        args = [...args, "--resume", session.sessionId, "--fork-session", ...NO_COMPACT];
        input = renderMessages({ ...req, messages: [{ role: "user", content: head.content.slice(prefix.length).trim() }, ...req.messages.slice(1)] });
      }
      const r = await claudeOnce(args, { input, cwd: this.cwd, bin: this.bin, env });
      // BEEP_CLI_RAW=<file>: every raw reply, for checking what the model actually wrote.
      if (process.env.BEEP_CLI_RAW) appendFileSync(process.env.BEEP_CLI_RAW, `=== ${req.purpose ?? ""}\n${r.text}\n\n`);
      // A fork reports the session's running total; this call is what it added (plus the turns, on the question that sent them).
      const spent = plus(since(r, forkedFrom), ingest ?? NOTHING);
      return { ...replyFrom(req, r.text, `toolu_${r.sessionId.slice(-12) || "cli"}`, spent.usage, r.durationMs || Date.now() - started), cost: spent.cost, reportedCost: spent.reportedCost };
    } catch (e) {
      if (e instanceof ClaudeCliFatal) this.fatal = e;
      throw e;
    } finally {
      rmSync(systemFile, { force: true });
    }
  }
}

/** Asked after the full arm's transcript when it goes in on its own, since the question comes in the next turn. */
export const TRANSCRIPT_ASK = "\n\n(That's all of our past chats. Reply with one short sentence; my question comes in my next message.)";
/** Asked after each turn of the full arm's transcript but the last. */
export const MORE_ASK = "\n\n(More of our past chats come in my next message. Reply with one word.)";
/** About a BEAM chat per turn (~75–100K tokens), the size Claude Code's own arms ingest without trouble. */
export const TURN_CHARS = 350_000;

/**
 * The full arm's transcript in turns of at most `max` characters, cut only where a chat starts ("### Chat on …") and,
 * inside a chat too big for one turn, where a message starts ("user: " or "assistant: " at a line's start), so no reply
 * is split across turns. The turns concatenated are the transcript, byte for byte. A single message over `max` stays whole.
 */
export function transcriptTurns(text: string, max = TURN_CHARS): string[] {
  const at = (re: RegExp, from: number, to: number) => [...text.slice(from, to).matchAll(re)].map((m) => from + m.index!);
  // A chat's header stays with its first message.
  const afterHeader = (c: number) => text.startsWith("### Chat on ", text.lastIndexOf("\n", c - 2) + 1);
  const pack = (from: number, to: number, cuts: number[]): [number, number][] => {
    const out: [number, number][] = [];
    let start = from;
    let last = from;
    for (const c of [...cuts.filter((c) => c > from && c < to), to]) {
      if (c - start > max && last > start) {
        out.push([start, last]);
        start = last;
      }
      last = c;
    }
    out.push([start, to]);
    return out;
  };
  return pack(0, text.length, at(/(?<=\n)### Chat on /g, 0, text.length))
    .flatMap(([a, b]) => (b - a > max ? pack(a, b, at(/(?<=\n)(?:user|assistant): /g, a, b).filter((c) => !afterHeader(c))) : [[a, b] as [number, number]]))
    .map(([a, b]) => text.slice(a, b));
}

/** Compaction's window past any transcript the full arm sends (fullTokensFor caps Opus at 800K), so it's never summarized. */
const NO_COMPACT = ["--autocompact", "1000k"];
/** Tokens and their list price, Claude Code's own estimate beside it. */
export type Spent = Pick<ClaudeResult, "usage" | "cost" | "reportedCost">;
const NOTHING: Spent = { usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0 }, cost: 0, reportedCost: 0 };
const KEYS = ["input", "output", "cacheRead", "cacheWrite", "cacheWrite1h"] as const;
const plus = (a: Spent, b: Spent): Spent => ({ usage: Object.fromEntries(KEYS.map((k) => [k, a.usage[k] + b.usage[k]])) as Spent["usage"], cost: a.cost + b.cost, reportedCost: a.reportedCost + b.reportedCost });

/**
 * What a resumed call added: Claude Code reports a resumed or forked session's running total (100K check: turns of
 * 113K, 340K, 634K and a 928K fork, each really sending 113K, 227K, 294K and 294K). A negative difference means this
 * Claude Code reported the call alone, so it's kept as is.
 */
export function since(r: Spent, before?: Spent): Spent {
  if (!before) return r;
  const d: Spent = { usage: Object.fromEntries(KEYS.map((k) => [k, r.usage[k] - before.usage[k]])) as Spent["usage"], cost: r.cost - before.cost, reportedCost: r.reportedCost - before.reportedCost };
  return KEYS.some((k) => d.usage[k] < 0) || d.cost < -1e-9 ? r : d;
}

/** `claude --version`, for the run's header and the preregistration; undefined when there's no claude. */
export function claudeVersion(bin = "claude"): string | undefined {
  const out = spawnSync(bin, ["--version"], { encoding: "utf8" });
  return out.status === 0 ? out.stdout.trim().split(/\s+/)[0] : undefined;
}
