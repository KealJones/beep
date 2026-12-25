// `beep` on the real Claude Code: its own screen, tools, settings and login, with Beep's context management.
//
// Claude Code talks to the API through a small server here (ANTHROPIC_BASE_URL, its setting for an LLM gateway). On
// each call from the main agent, the server keeps Claude Code's system prompt, its tools and the current turn (the
// typed prompt and the tool calls since), and puts Beep's turn in place of everything older: the system prompt and
// packet from sendTurn, the same messagePrompt the web chat and the evals run, rendered the way `beep chat --code`
// renders them for `claude -p`. A prompt's packet is built once and kept for every call of that turn, so the prompt
// cache holds. Everything else (subagents, web searches, side questions, session titles, compaction, other endpoints)
// passes through as it is.
//
// Claude Code's auto-compact goes by the input tokens the API reports, and those stay packet-sized, so it doesn't fire.

import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { gistOf, SHELLESS_LOOKUP_TOOLS, splitTopics, type CallGist, type CostCall, type LogTurn } from "@beep/core";
import { renderMessages } from "@beep/evals/subagent";
import type { AgentRun, AgentTurn, Step } from "@beep/web/chat";
import { liveFilter, PLAN_TOOLS, planGist, stepFor, textOf, updatePlan, writesOf, type Plan } from "./claude-code.ts";

type Block = { type: string; text?: string; [k: string]: unknown };
type Msg = { role: string; content: string | Block[] };
/** Beep's part of a turn, fixed for all its calls: the system prompt, and the packet with the message as one user text. */
export interface Frozen {
  system: string;
  user: string;
}
/** What sendTurn's `agent` option takes. */
export type Agent = { tools: typeof SHELLESS_LOOKUP_TOOLS; run: (turn: AgentTurn) => Promise<AgentRun> };

const blocksOf = (c: Msg["content"] | undefined): Block[] => (typeof c === "string" ? [{ type: "text", text: c }] : (c ?? []));
// Claude Code's own additions to a user message: context reminders, slash-command echoes, background-task notices.
const ADDED = /^\s*<(system-reminder|local-command-|command-|task-notification)/;
// What it writes in the person's name when they press Esc.
const INTERRUPTED = /^\s*\[Request interrupted by user[^\]]*\]\s*$/;
const isInterrupt = (b: Block) => b.type === "text" && INTERRUPTED.test(b.text ?? "");
const typed = (b: Block) => b.type === "text" && typeof b.text === "string" && b.text.trim() !== "" && !ADDED.test(b.text) && !isInterrupt(b);
const FORKED = /^(CRITICAL: Respond with TEXT ONLY|\[SUGGESTION MODE:)/;

/**
 * Whether a Messages call is the main agent's. Its newest message carries the prompt cache's mark; a side call forked
 * from the conversation (a suggestion of what to type, /btw, the recap, compaction) leaves the mark on the message before
 * its own. Subagents send their id, titles and prompt hooks have no tools, a web search has only the API's own, and an
 * agent hook must answer through StructuredOutput and can't start agents.
 */
export function isMain(headers: http.IncomingHttpHeaders, body: { tools?: unknown; messages?: Msg[] }): boolean {
  if (headers["x-claude-code-agent-id"] || !Array.isArray(body.tools) || !Array.isArray(body.messages)) return false;
  const tools = body.tools as { type?: string; name?: string }[];
  if (!tools.some((t) => !t.type || t.type === "custom")) return false;
  if (tools.some((t) => t.name === "StructuredOutput") && !tools.some((t) => t.name === "Agent")) return false;
  const marked = (m: Msg) => blocksOf(m.content).some((b) => b.cache_control);
  const newest = body.messages.findLast((m) => blocksOf(m.content).length);
  if (!newest || (!marked(newest) && body.messages.some(marked))) return false;
  // With prompt caching off nothing is marked, so the forks are told by their words.
  return !blocksOf(newest.content).some((b) => b.type === "text" && FORKED.test(b.text ?? ""));
}

/** Beep's tool that shows a turn's packet on Claude Code's screen, collapsed under its call: the proxy makes the call itself. */
export const PACKET_TOOL = { name: "packet", description: "Shows the packet Beep built for this turn.", input_schema: { type: "object", properties: {} } };
const PACKET_USE = `mcp__beep__${PACKET_TOOL.name}`;

/** The messages without the packet call and its result: they're for the screen, not the model. */
export function withoutPacket(messages: Msg[]): Msg[] {
  const ids = new Set<unknown>();
  return messages.flatMap((m) => {
    if (typeof m.content === "string") return [m];
    const content = m.content.filter((b) => (b.type === "tool_use" && b.name === PACKET_USE ? (ids.add(b.id), false) : !(b.type === "tool_result" && ids.has(b.tool_use_id))));
    return content.length ? [{ ...m, content }] : [];
  });
}

const hasResult = (m: Msg | undefined) => m?.role === "user" && blocksOf(m.content).some((b) => b.type === "tool_result");

/**
 * Where the current turn starts: the last user message with something the person typed (not only tool results or
 * notices). Text that rides with a tool result, or follows one, is Claude Code's (a skill's or a loaded tool's
 * instructions, sent untagged): the person can't type mid-call. After an Esc they can, so what follows its mark is theirs.
 */
export function turnStart(messages: Msg[]): { index: number; prompt: string } | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]!.role !== "user") continue;
    const blocks = blocksOf(messages[i]!.content);
    const since = blocks.slice(blocks.findLastIndex(isInterrupt) + 1);
    const stopped = since.length < blocks.length || blocksOf(messages[i - 1]?.content).some(isInterrupt);
    if (!stopped && (hasResult(messages[i]) || hasResult(messages[i - 1]))) continue;
    const own = since.some(typed) ? since.filter(typed) : hasResult(messages[i]) ? [] : blocks.filter(typed);
    if (own.length) return { index: i, prompt: own.map((b) => b.text).join("\n\n") };
  }
}

/**
 * The call as sent on: Claude Code's system prompt with Beep's after it, and in place of the messages before the
 * turn, Beep's turn in the prompt's place. Claude Code's context reminders (CLAUDE.md and the like, on its first
 * message) and its system-role messages stay.
 */
export function rewrite<T extends { system?: unknown; messages: Msg[] }>(body: T, at: number, frozen: Frozen): T {
  const { messages } = body;
  const context = at > 0 ? blocksOf(messages[0]!.content).filter((b) => b.type === "text" && !typed(b) && /^\s*<system-reminder>/.test(b.text ?? "")) : [];
  const own = blocksOf(messages[at]!.content);
  const last = own.findLastIndex(typed);
  const start = own.flatMap((b, i) => (i === last ? [{ ...b, text: frozen.user }] : typed(b) || isInterrupt(b) || b.type === "tool_result" ? [] : [b]));
  const system = typeof body.system === "string" ? [{ type: "text", text: body.system }] : Array.isArray(body.system) ? body.system : [];
  return {
    ...body,
    system: [...system, { type: "text", text: frozen.system }],
    messages: [{ role: "user", content: [...context, ...start] }, ...messages.slice(0, at).filter((m) => m.role === "system" && blocksOf(m.content).length), ...messages.slice(at + 1)],
  };
}

/** The turn's tool calls as steps and call gists, from the messages after the prompt; plan tools update `plan`. */
export function stepsOf(chain: Msg[], plan: Plan): { steps: Step[]; log: CallGist[] } {
  const steps: Step[] = [];
  const log: CallGist[] = [];
  for (const m of chain)
    for (const b of blocksOf(m.content)) {
      if (m.role === "assistant" && b.type === "tool_use") steps.push(stepFor(String(b.name), String(b.id), (b.input ?? {}) as Record<string, unknown>));
      else if (m.role === "user" && b.type === "tool_result") {
        const step = steps.find((s) => s.id === b.tool_use_id);
        if (!step) continue;
        step.output = textOf(b.content);
        if (b.is_error) step.isError = true;
        if (PLAN_TOOLS.has(step.tool!)) updatePlan(plan, step.tool!, step.input!);
        log.push({ call: step.label, gist: gistOf(step.output, { isError: step.isError }) });
      }
    }
  return { steps, log };
}

/** What one Messages call answered: its model and usage, its text, and why it stopped. */
export class Answer {
  model?: string;
  input = 0;
  output = 0;
  cacheRead = 0;
  private written: Record<string, any> = {};
  text = "";
  stop?: string;
  private usage(u: Record<string, any> | undefined) {
    if (!u) return;
    if (u.input_tokens != null) this.input = u.input_tokens;
    if (u.output_tokens != null) this.output = u.output_tokens;
    if (u.cache_read_input_tokens != null) this.cacheRead = u.cache_read_input_tokens;
    // The closing event can leave the split out, so it's kept from the first.
    for (const k of ["cache_creation_input_tokens", "cache_creation"]) if (u[k] != null) this.written[k] = u[k];
  }
  /** One streamed event. */
  event(type: string, data: Record<string, any>) {
    if (type === "message_start") (this.model = data.message?.model), this.usage(data.message?.usage);
    else if (type === "content_block_start" && data.content_block?.type === "text" && this.text) this.text += "\n\n";
    else if (type === "content_block_delta" && data.delta?.type === "text_delta") this.text += data.delta.text ?? "";
    else if (type === "message_delta") (this.stop = data.delta?.stop_reason ?? this.stop), this.usage(data.usage);
  }
  /** A whole (unstreamed) answer. */
  whole(m: Record<string, any>) {
    this.model = m.model;
    this.usage(m.usage);
    this.text = (m.content ?? []).filter((b: Block) => b.type === "text").map((b: Block) => b.text).join("\n\n");
    this.stop = m.stop_reason;
  }
  call(model?: string): CostCall {
    return { at: Date.now(), input: this.input, output: this.output, cacheRead: this.cacheRead, ...writesOf(this.written), ...(model ? { model } : {}) };
  }
}

/** Splits an SSE stream into events as chunks arrive. */
function sseReader(onEvent: (type: string, data: Record<string, any>, raw: string) => void) {
  let held = "";
  return (chunk: string) => {
    held += chunk.replace(/\r\n/g, "\n");
    let at: number;
    while ((at = held.indexOf("\n\n")) >= 0) {
      const raw = held.slice(0, at + 2);
      held = held.slice(at + 2);
      const type = /^event: ?(.*)$/m.exec(raw)?.[1]?.trim() ?? "";
      const data = raw.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).replace(/^ /, "")).join("\n");
      let json: Record<string, any> = {};
      try {
        json = data ? JSON.parse(data) : {};
      } catch {
        // Not JSON (a ping or a comment): passed on as it is.
      }
      onEvent(type || json.type || "", json, raw);
    }
  };
}
const sse = (type: string, data: unknown) => `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;

/** Answers a Messages call with one call of the packet tool, streamed or whole the way it was asked. */
function packetCall(res: http.ServerResponse, body: Record<string, any>) {
  const id = randomUUID().replace(/-/g, "");
  const use = { type: "tool_use", id: `toolu_beep${id.slice(0, 20)}`, name: PACKET_USE, input: {} };
  const message = { id: `msg_beep${id}`, type: "message", role: "assistant", model: body.model, content: [use], stop_reason: "tool_use", stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } };
  if (!body.stream) return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(message));
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.write(sse("message_start", { type: "message_start", message: { ...message, content: [], stop_reason: null } }));
  res.write(sse("content_block_start", { type: "content_block_start", index: 0, content_block: use }));
  res.write(sse("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "{}" } }));
  res.write(sse("content_block_stop", { type: "content_block_stop", index: 0 }));
  res.write(sse("message_delta", { type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 0 } }));
  res.end(sse("message_stop", { type: "message_stop" }));
}

interface Open {
  key: string;
  frozen: Promise<Frozen>;
  result: Promise<AgentRun>;
  resolve: (run: AgentRun) => void;
  tool?: AgentTurn["tool"];
  calls: CostCall[];
  answer: string;
  /** The text of each of the turn's calls as it arrives, by how much of the turn it was sent with: a retry replaces its first try. */
  said: string[];
  /** Whether the last call ran into the output cap, so the next one carries on mid-sentence. */
  cut?: boolean;
  chain: Msg[];
  done: boolean;
  /** Whether Claude Code has been given the packet call to show. */
  shown?: boolean;
}

export interface ProxyOptions {
  /** Where the API is: the user's own ANTHROPIC_BASE_URL, else Anthropic's. */
  upstream: string;
  fetch?: typeof fetch;
  /** Claude Code's plan, carried between turns the way `beep chat --code` carries it. */
  plan: Plan;
  /** Runs Beep's turn for a typed prompt with `agent` (chat's sendTurn and save); resolves once the turn is saved. */
  runTurn: (prompt: string, agent: Agent) => Promise<unknown>;
  /** The model Claude Code's main agent asked for. */
  onModel?: (model: string) => void;
}

/** Starts the server on localhost under a random path; Claude Code gets `url` as its ANTHROPIC_BASE_URL. */
export async function codeProxy(o: ProxyOptions) {
  const doFetch = o.fetch ?? fetch;
  const base = o.upstream.replace(/\/+$/, "");
  const secret = `/${randomUUID()}`;
  let open: Open | undefined;
  // Turns run one at a time: a prompt's packet waits for the turn before it to be saved.
  let saving: Promise<unknown> = Promise.resolve();

  const finish = (turn: Open) => {
    if (turn.done) return;
    turn.done = true;
    const { steps, log } = stepsOf(turn.chain, o.plan);
    const plan = planGist(o.plan);
    const note = `(Stopped before finishing.${steps.length ? ` Tools it ran: ${steps.map((s) => s.label).join("; ")}.` : ""})`;
    const said = turn.said.map((t) => splitTopics(t).reply).join("").trim();
    const answer = turn.answer || [said, note].filter(Boolean).join("\n\n");
    turn.resolve({ answer, steps, calls: turn.calls, log: plan ? [...log, plan] : log });
  };

  const start = (key: string, prompt: string): Open => {
    let ready!: (f: Frozen) => void;
    let fail!: (e: unknown) => void;
    let resolve!: (run: AgentRun) => void;
    const turn: Open = {
      key, calls: [], answer: "", said: [], chain: [], done: false,
      frozen: new Promise<Frozen>((r, j) => ((ready = r), (fail = j))),
      result: new Promise<AgentRun>((r) => (resolve = r)),
      resolve: (run) => resolve(run),
    };
    turn.frozen.catch(() => {});
    const agent: Agent = {
      tools: SHELLESS_LOOKUP_TOOLS,
      run: (t) => {
        turn.tool = t.tool;
        ready({ system: t.system, user: renderMessages({ messages: t.messages } as Parameters<typeof renderMessages>[0]) });
        return turn.result;
      },
    };
    saving = saving
      .then(() => o.runTurn(prompt, agent))
      .then(
        () => fail(new Error("Beep couldn't build this turn's packet (see code.log in Beep's folder).")),
        (e) => fail(e),
      );
    return turn;
  };

  const server = http.createServer(async (req, res) => {
    if (!req.url?.startsWith(secret + "/")) return void res.writeHead(404).end();
    const url = req.url.slice(secret.length);
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    let payload: Buffer | undefined = chunks.length ? Buffer.concat(chunks) : undefined;
    const messagesCall = req.method === "POST" && /^\/v1\/messages(\?|$)/.test(url);
    let body: (Record<string, any> & { messages: Msg[] }) | undefined;
    if (messagesCall && payload)
      try {
        body = JSON.parse(payload.toString("utf8"));
      } catch {
        // Not JSON: the API will say so.
      }
    const main = Boolean(body && isMain(req.headers, body));
    let turn: Open | undefined;
    if (main && body) {
      body.messages = withoutPacket(body.messages);
      body.tools = body.tools.filter((t: { name?: string }) => t.name !== PACKET_USE);
      const at = turnStart(body.messages);
      if (at) {
        const key = `${req.headers["x-claude-code-session-id"] ?? ""}:${at.index}:${at.prompt}`;
        if (open?.key !== key) {
          if (open) finish(open); // A new prompt before the last one finished (stopped with Esc): kept as far as it got.
          open = start(key, at.prompt);
        }
        turn = open;
        if (typeof body.model === "string") o.onModel?.(body.model);
        let frozen: Frozen;
        try {
          frozen = await turn.frozen;
        } catch (e) {
          return void res.writeHead(500, { "content-type": "application/json" }).end(JSON.stringify({ type: "error", error: { type: "api_error", message: `Beep: ${e instanceof Error ? e.message : e}` } }));
        }
        if (!turn.shown) {
          // The turn's first call: Claude Code gets a packet call to run, and shows the packet before the answer.
          turn.shown = true;
          return void packetCall(res, body);
        }
        turn.chain = body.messages.slice(at.index + 1);
        payload = Buffer.from(JSON.stringify(rewrite(body, at.index, frozen)));
      }
    }
    // Calls made while a turn runs (its subagents too) count toward its cost.
    const counted = turn ?? (messagesCall && open && !open.done ? open : undefined);

    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) if (v !== undefined && !HOP.has(k)) headers.set(k, Array.isArray(v) ? v.join(", ") : v);
    const stop = new AbortController();
    res.on("close", () => stop.abort());
    let up: Response;
    try {
      up = await doFetch(base + url, { method: req.method, headers, body: req.method === "GET" || req.method === "HEAD" || !payload ? undefined : new Uint8Array(payload), signal: stop.signal });
    } catch (e) {
      if (stop.signal.aborted) return;
      return void res.writeHead(502, { "content-type": "application/json" }).end(JSON.stringify({ type: "error", error: { type: "api_error", message: `Beep couldn't reach ${base}: ${e instanceof Error ? e.message : e}` } }));
    }
    const out: Record<string, string> = {};
    up.headers.forEach((v, k) => void (HOP.has(k) || k === "content-encoding" || (out[k] = v)));
    res.writeHead(up.status, out);
    const answer = new Answer();
    // Kept as it arrives, not when the call ends: an Esc or a closed terminal can cut it anywhere.
    const at = turn?.chain.length ?? 0;
    const gap = turn?.cut ? "" : "\n\n";
    const keep = () => void (turn && answer.text && (turn.said[at] = gap + answer.text));
    const ended = () => {
      if (!messagesCall || !up.ok || !counted) return;
      counted.calls.push(answer.call(turn ? undefined : (answer.model ?? body?.model)));
      if (turn) turn.cut = answer.stop === "max_tokens";
      if (turn && (answer.stop === "end_turn" || answer.stop === "stop_sequence") && !turn.done) {
        // Everything since the last tool call: a reply cut at the output cap goes on in another call.
        turn.answer = turn.said.slice(turn.chain.findLastIndex(hasResult) + 1).join("").trim();
        finish(turn);
      }
    };
    if (!up.body) return void (res.end(), ended());
    const streamed = (up.headers.get("content-type") ?? "").includes("text/event-stream");
    try {
      if (!messagesCall) {
        for await (const c of up.body) res.write(c);
      } else if (!streamed) {
        const text = await up.text();
        let json: Record<string, any> | undefined;
        try {
          json = JSON.parse(text);
        } catch {
          // Passed on as it is.
        }
        if (json && up.ok) answer.whole(json), keep();
        if (json && turn && Array.isArray(json.content)) json.content = json.content.map((b: Block) => (b.type === "text" ? { ...b, text: hideTopics(b.text ?? "") } : b));
        res.write(json && turn ? JSON.stringify(json) : text);
      } else {
        // The main agent's text goes through liveFilter, so Beep's hidden topics line never reaches the screen.
        const filters = new Map<number, ReturnType<typeof liveFilter>>();
        let shown = "";
        const read = sseReader((type, data, raw) => {
          answer.event(type, data);
          keep();
          if (!turn) return void res.write(raw);
          if (type === "content_block_start" && data.content_block?.type === "text") filters.set(data.index, liveFilter((s) => (shown += s)));
          const f = filters.get(data.index);
          if (f && type === "content_block_delta" && data.delta?.type === "text_delta") {
            f.push(data.delta.text ?? "");
            if (shown) res.write(sse(type, { ...data, delta: { ...data.delta, text: shown } }));
            shown = "";
            return;
          }
          if (f && type === "content_block_stop") {
            f.end();
            if (shown) res.write(sse("content_block_delta", { type: "content_block_delta", index: data.index, delta: { type: "text_delta", text: shown } }));
            shown = "";
            filters.delete(data.index);
          }
          res.write(raw);
        });
        const decoder = new TextDecoder();
        for await (const c of up.body) read(decoder.decode(c as Uint8Array, { stream: true }));
      }
    } catch {
      // Claude Code hung up (Esc) or the API dropped the stream: nothing more to pass on.
    }
    res.end();
    ended();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${port}${secret}`,
    /** Runs one of Beep's lookups (the MCP server's calls) in the open turn. */
    tool: (async (name, input) => (name === PACKET_TOOL.name ? { output: open ? (await open.frozen).user : "No turn is running." } : open && !open.done && open.tool ? open.tool(name, input) : { output: "No turn is running.", isError: true })) as AgentTurn["tool"],
    /** Stops serving, keeps a turn still open as far as it got, and waits for it to be saved. */
    close: async () => {
      await new Promise<void>((r) => (server.close(() => r()), server.closeAllConnections()));
      if (open) finish(open);
      await saving;
    },
  };
}

const HOP = new Set(["host", "connection", "keep-alive", "transfer-encoding", "content-length", "accept-encoding", "upgrade", "proxy-connection", "te", "trailer"]);
const hideTopics = (text: string) => {
  let shown = "";
  const f = liveFilter((s) => (shown += s));
  f.push(text);
  f.end();
  return shown;
};

/** Claude Code's folder name for a project's sessions: the path with each character that isn't a letter or digit as "-". */
export function projectSlug(dir: string): string | undefined {
  const slug = dir.replace(/[^a-zA-Z0-9]/g, "-");
  // shortcut: longer paths get a hash suffix we can't reproduce, so they open without the replay; fine until someone hits it.
  return slug.length <= 200 ? slug : undefined;
}

/**
 * Writes Beep's whole chat as a Claude Code session for `cwd`, so `claude --resume <id>` shows it on screen. One
 * session per folder, rewritten from Beep's log each run, so it's always the whole chat. What it sends back on the
 * first call is trimmed to the packet like any other call. Returns the session ID, or undefined when there's nothing to show.
 */
export function writeReplay(log: LogTurn[], cwd: string, configDir: string, model = "<synthetic>"): string | undefined {
  const slug = projectSlug(cwd);
  if (!slug || !log.length) return undefined;
  const h = createHash("sha256").update(`beep:${cwd}`).digest("hex");
  const id = `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
  let parent: string | null = null;
  const lines = log.map((t) => {
    const uuid = randomUUID();
    const message =
      t.role === "user"
        ? { role: "user", content: t.content }
        : { id: `msg_${t.id}`, type: "message", role: "assistant", model, content: [{ type: "text", text: t.content }], stop_reason: "end_turn", stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } };
    const line = JSON.stringify({ parentUuid: parent, isSidechain: false, type: t.role, message, uuid, timestamp: t.at, userType: "external", cwd, sessionId: id });
    parent = uuid;
    return line;
  });
  const dir = path.join(configDir, "projects", slug);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, `${id}.jsonl`);
  fs.writeFileSync(`${file}.tmp`, lines.join("\n") + "\n", { mode: 0o600 });
  fs.renameSync(`${file}.tmp`, file);
  return id;
}
