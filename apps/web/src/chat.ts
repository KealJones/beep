// One chat turn: build the packet from history, send it to the model, and add both turns to history.
// No DOM here, so the test can run it in Node with a fake fetch.

import { anthropicProvider, estimateTokens, messagePrompt, PROFILES, runTurn, type CallGist, type CostCall, type Embed, type Msg, type Profile, type Provider, type ReplyBlock, type Session, type Task, type TurnError } from "@beep/core";
import { costOf, usageOf, decide, DEFAULT_PERMISSIONS, githubRule, offeredTools, siteOf, spentLastHour, type Permissions, type Spend, type Usage } from "./permissions.ts";
import { codeIndex, runTool, saveOutput, toolDefs, type ToolContext } from "./tools.ts";

// The "best guess" trust note is off here: the R&D loop's 50-question run found it about tripled searches and doubled tokens with no accuracy gain.
// The same profile the evals use, so every entry point runs the same packet.
export const PROFILE = PROFILES.claude;
/**
 * The profile a turn runs: the one picked in settings (claude when none), the same profile the evals run, whose packet
 * lookups arrive as real tool calls the model can judge and run again. When the user's settings block search_history
 * or find_code, a call to it can't be sent, so the lookups go back in the packet block.
 */
export function turnProfile(opts: Pick<TurnOptions, "permissions" | "profile">, rawTurns?: number): Profile {
  const base = opts.profile ?? PROFILE;
  const blocked = opts.permissions && ["search_history", "find_code"].some((t) => decide(opts.permissions!, t) === "deny");
  return { ...base, rawTurns: rawTurns ?? base.rawTurns, ...(blocked ? { packetAs: "block" as const } : {}) };
}


const INTRO =
  "You are a helpful assistant in a long-running chat with the user. Each message comes with a packet of what seemed relevant from your past chats with them. Use it when it helps. If it doesn't say and you don't know, say so instead of guessing.";
const TONE = "Write like you're texting a friend: plain and conversational, no headings or tables.";
export const SYSTEM = `${INTRO} You also have tools: a bash shell (with git and gh) whose /home and /repos files stay in this browser, a search of all your past chats, and web search and fetch. Web search and fetch can run code in Anthropic's own sandbox: that's a different computer from your bash shell, so files made there aren't in your /home, /repos or /tmp. ${TONE}`;
/** For providers without Anthropic's server tools, which can't search the web or read pages. */
export const SYSTEM_NO_WEB = `${INTRO} You also have tools: a bash shell (with git and gh) whose /home and /repos files stay in this browser, and a search of all your past chats. You can't search the web or read web pages here. ${TONE}`;
/** The system prompt's opening for the turn's provider. */
export const systemFor = (opts: Pick<TurnOptions, "provider">) => (opts.provider && !opts.provider.serverTools ? SYSTEM_NO_WEB : SYSTEM);

export const VOICE_NOTE =
  "You're on a voice call: your reply is read aloud. Keep it short and spoken, with no lists, links, code or markdown. Their message was dictated by speech recognition, so words may be misheard (\"get\" for \"git\"): read it charitably and only ask if it's truly unclear.";

export const MODELS = ["claude-sonnet-5-5", "claude-opus-5-5", "claude-haiku-5-5"];

/** One session per local day, so retrieved history carries a date. The format sorts as text, like core expects. */
export function dayLabel(now: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  const weekday = now.toLocaleDateString("en-US", { weekday: "short" });
  return `${now.getFullYear()}/${pad(now.getMonth() + 1)}/${pad(now.getDate())} (${weekday})`;
}

export interface TurnOptions {
  /** The Anthropic key, used when there's no `provider`. */
  apiKey: string;
  model: string;
  /** Who runs the model (core's providers.ts); Anthropic with `apiKey` when left out. */
  provider?: Provider;
  /** The model's profile, picked in settings; claude when left out. */
  profile?: Profile;
  now?: Date;
  fetch?: typeof fetch;
  /** localStorage when left out: the GitHub sign-in, and where /home used to be kept. */
  store?: ToolContext["store"];
  /** Where the shell keeps /home and /repos (the browser's LightningFS when left out). */
  disk?: ToolContext["disk"];
  /** On a voice call the reply is read aloud, so the model is asked to keep it short and speakable. */
  voice?: boolean;
  /** How many of today's latest turns go word for word; the packet searches everything else. */
  rawTurns?: number;
  /** Called with the turn's steps whenever one starts or finishes, for the live tool-call list under the typing bubble. */
  onStep?: (steps: readonly Step[]) => void;
  /** What may run without asking; everything is allowed when left out. */
  permissions?: Permissions;
  /** Shows an ask and resolves true when the user allows it. With none, anything that needs asking is refused. */
  approve?: (ask: Ask) => Promise<boolean>;
  /** The spending log the hourly cap is checked against; each API response adds to it. */
  spend?: { log: Spend[]; record: (s: Spend) => void };
  /** More history the packet may search, like side threads. */
  extraSessions?: Session[];
  /** The profile's embedder (embedder.ts), for the packet's and the search tool's embedding veto. */
  embed?: Embed;
  /** A note added to the end of the packet, like the list of open side threads. */
  note?: string;
  /** Images and PDFs sent with this message. */
  attachments?: Attachment[];
  /** Standing rules the user undid, word for word; the packet leaves them out. */
  mutedRules?: string[];
  /** Cancels the turn: the call throws and history is left as it was. */
  signal?: AbortSignal;
  /** The previous reply's call log (TurnResult.log), so this turn sees what it already did. */
  lastCalls?: CallGist[];
  /** The previous reply's plan, when it waited on an answer or was paused (TurnResult.task). */
  lastTask?: Task;
}

/** A file sent with a message: base64 data, as the Messages API takes it. */
export interface Attachment {
  name: string;
  type: string;
  data: string;
}

/** One thing the model wants to do that the user's settings say to ask about. */
export interface Ask {
  tool: string;
  label: string;
  detail: string;
  site?: string;
  /** What "Always allow" remembers for a GitHub write (Permissions.grants). */
  grant?: string;
  /** Ask every time: no "Always allow". */
  fresh?: boolean;
}

/** One tool call in a turn, as the chat shows it. */
/** One tool call in a turn: what ran, with exactly what input, and what came back. */
export interface Step {
  /** The tool's name, as the model called it ("bash", "search_history", "web_search"…). */
  tool?: string;
  /** The call's id from the API. */
  id?: string;
  /** The call's input, whole: the full command, query or URL. */
  input?: Record<string, unknown>;
  /** One line for the chat, like "$ ls /home". */
  label: string;
  /** What came back, whole, except in this browser's own copy (trimSteps). Server tools' results are rendered as text. */
  output?: string;
  isError?: boolean;
  /** This copy's output was cut to fit the browser's storage; the full one is in IndexedDB and the GitHub repo. */
  truncated?: boolean;
  /** Set while the call is still going; never saved. */
  running?: boolean;
}

/** The copy kept in localStorage: outputs over 4K characters cut short and marked, so storage doesn't fill up. */
export const trimSteps = (steps: readonly Step[]): Step[] =>
  steps.map((s) => (s.output !== undefined && s.output.length > 4000 ? { ...s, output: `${s.output.slice(0, 4000)}\n…`, truncated: true } : s));

export interface TurnResult {
  answer: string;
  /** The <packet> block as the model got it ("" for none). */
  packet: string;
  /** The tool calls made for the model before it saw the message: tool, input and result, like the answer's steps. */
  prefetch: Step[];
  packetTokens: number;
  /** Today's latest turns, sent word for word after the packet. */
  rawTurns: number;
  /** Where the new user turn sits, for keying the packet. */
  sessionId: string;
  turn: number;
  steps: Step[];
  /** Each API call the turn made, for the cost meter. */
  calls: CostCall[];
  /** Tokens of packet and raw turns sent in place of the history. */
  context: number;
  /** Each call of the turn with a short gist of what it returned (core's runTurn); save it and pass it as the next turn's lastCalls. */
  log: CallGist[];
  /** A plan waiting on the user or paused; save it and pass it as the next turn's lastTask. */
  task?: Task;
}

/** Sends one message. Only changes `history` once the answer is back, so a failed call loses nothing. */
export async function sendTurn(history: Session[], message: string, opts: TurnOptions): Promise<TurnResult> {
  const today = dayLabel(opts.now ?? new Date());
  // Always a packet, even on a short chat (the profile's switchAt would send it whole), since seeing it is the point.
  const profile = turnProfile(opts, opts.rawTurns);
  const searchable = opts.extraSessions?.length ? [...history, ...opts.extraSessions] : history;
  // core's messagePrompt, the code the evals run: a packet that found nothing older isn't sent at all.
  const system = `${systemFor(opts)}${opts.voice ? `\n\n${VOICE_NOTE}` : ""}\n\nToday is ${today}.`;
  const { packet, block, prefetched, tokens, prompt, search, code } = messagePrompt({ system, history: searchable, message, profile, currentSessionId: today, embed: opts.embed, note: opts.note, mutedRules: opts.mutedRules, code: await codeIndex(opts.disk, opts.store), lastCalls: opts.lastCalls });
  const messages: unknown[] = [...prompt.messages];
  withAttachments(messages, opts.attachments);
  const { answer, steps, calls, log, task } = await runModel(prompt.system, messages, opts, { history: searchable, profile, store: opts.store, disk: opts.disk, fetch: opts.fetch, embed: opts.embed, search, code }, true, { prefetch: prompt.prefetch, request: message });
  // What stood in for the history: the packet and the turns sent raw (the cost meter takes these out for a classic chat).
  const context = tokens + packet.recentTurns.reduce((n, t) => n + estimateTokens(t.content), 0);

  let session = history.find((s) => s.id === today);
  if (!session) history.push((session = { id: today, date: today, turns: [] }));
  session.turns.push({ role: "user", content: message + attachedNote(opts.attachments) }, { role: "assistant", content: answer });
  return { answer, packet: block, prefetch: prefetchSteps(prefetched), packetTokens: tokens, rawTurns: packet.recentTurns.length, sessionId: today, turn: session.turns.length - 2, steps, calls, context, log, ...(task ? { task } : {}) };
}

/** The packet's prefetched calls as steps, labeled the way the same tools label the model's own calls. */
export const prefetchSteps = (calls: { id: string; name: string; input: { query?: string }; result: string }[]): Step[] =>
  calls.map((c) => ({
    tool: c.name,
    id: c.id,
    input: c.input,
    label: c.name === "search_history" ? `searched past chats for “${c.input.query}”` : c.name === "recent_calls" ? "looked at the last reply's tool calls" : `looked up code for “${(c.input.query ?? "").replace(/\s+/g, " ").slice(0, 60)}”`,
    output: c.result,
  }));

/** "[Attached: a.png, b.pdf]" on the saved turn, so later packets and searches know a file came with it. */
export const attachedNote = (files?: Attachment[]) => (files?.length ? `\n\n[Attached: ${files.map((f) => f.name).join(", ")}]` : "");

/** Puts the files in front of the text of the last user message, as image and document blocks. */
export function withAttachments(messages: unknown[], files?: Attachment[]) {
  if (!files?.length) return;
  const last = messages.at(-1) as { content: unknown };
  const blocks = files.map((f) =>
    f.type === "application/pdf"
      ? { type: "document", source: { type: "base64", media_type: f.type, data: f.data }, title: f.name }
      : { type: "image", source: { type: "base64", media_type: f.type, data: f.data } },
  );
  const text = String(last.content);
  last.content = text.trim() ? [...blocks, { type: "text", text }] : blocks; // The API refuses an empty text block.
}

/**
 * The model loop: core's runTurn, the same loop the evals run. It calls the API, runs tools (asking first where the
 * settings say to), and goes back until it answers; when a round won't fit the profile's window it carries on in a
 * fresh context. `messages` is the first context; `prefetch` the calls made for the model before it saw the message.
 * With tools off, it's one plain call.
 */
export async function runModel(
  system: string,
  messages: unknown[],
  opts: TurnOptions,
  toolCtx: ToolContext,
  tools = true,
  more: { prefetch?: unknown[]; request?: string } = {},
): Promise<{ answer: string; steps: Step[]; calls: CostCall[]; log: CallGist[]; task?: Task }> {
  const doFetch = opts.fetch ?? fetch;
  const provider = opts.provider ?? anthropicProvider(opts.apiKey);
  // Web search and fetch run on Anthropic's side, so other providers aren't offered them.
  const defs = toolDefs(opts.model).filter((d) => provider.serverTools || !("type" in d));
  const perms = opts.permissions ?? { ...DEFAULT_PERMISSIONS, preset: "auto" as const, capPerHour: Infinity };
  const approved = new Set<string>();
  const steps: Step[] = [];
  const billed: CostCall[] = [];
  const profile = toolCtx.profile ?? opts.profile ?? PROFILE;
  const last = messages.at(-1) as { content?: unknown } | undefined;
  try {
    // No cap on rounds: a turn runs until the model answers, the hourly spending cap stops it, or you stop it.
    const out = await runTurn({
      profile,
      system,
      messages: messages as Msg[],
      prefetch: (more.prefetch ?? []) as Msg[],
      request: more.request ?? (typeof last?.content === "string" ? last.content : ""),
      tools: () => (tools ? offeredTools(defs, perms, approved) : []),
      lastCalls: opts.lastCalls,
      lastTask: opts.lastTask,
      signal: opts.signal,
      save: saveOutput,
      count: provider.count ? (req) => provider.count!({ model: opts.model, ...req }) : undefined,
      async call(req) {
        // The cap is on what's metered, so a free provider still runs once Claude spending reaches it.
        if (provider.metered && opts.spend && spentLastHour(opts.spend.log) >= perms.capPerHour)
          throw new Error(`That hit your spending cap of $${perms.capPerHour} an hour. Raise it in Settings to keep going.`);
        const at = Date.now();
        const body = await provider.call({ model: opts.model, system: req.system, maxTokens: req.maxTokens, messages: req.messages, ...(req.tools ? { tools: req.tools } : {}), ...(req.toolChoice ? { toolChoice: req.toolChoice } : {}), signal: opts.signal }, doFetch);
        // Only Anthropic's prices are known; other providers' calls aren't metered or counted toward the cap.
        if (provider.metered) {
          opts.spend?.record({ at: Date.now(), usd: costOf(opts.model, body?.usage as Usage) });
          billed.push({ at, ...usageOf(body?.usage as Usage) });
        }
        return body;
      },
      onReply(content) {
        // Server tools (web search and fetch, and the code execution they run) ran on Anthropic's side: their calls and
        // results both come back in this reply.
        for (const b of content as ReplyBlock[]) {
          if (b.type === "server_tool_use") report(steps, opts, { tool: b.name, id: b.id, input: b.input ?? {}, label: serverLabel(b) });
          const step = b.tool_use_id && b.type.endsWith("_tool_result") ? steps.find((s) => s.id === b.tool_use_id) : undefined;
          if (step) Object.assign(step, serverResult(b.content)), opts.onStep?.(steps);
        }
      },
      // What the loop did itself (planned, finished a step, started fresh), and calls it refused without running them.
      onEvent: (e) =>
        report(steps, opts, { tool: e.tool, label: e.call ? startLabel({ type: "tool_use", ...e.call }) : e.label, ...(e.call ? { id: e.call.id, input: e.call.input } : {}), ...(e.output !== undefined ? { output: e.output } : {}), ...(e.isError ? { isError: true } : {}) }),
      async runTool(b) {
        // Shown as soon as it starts, so the count goes up live; the label and output settle when it's done.
        const step: Step = { tool: b.name, id: b.id, input: b.input, label: startLabel({ type: "tool_use", ...b }), running: true };
        steps.push(step);
        opts.onStep?.(steps);
        const run = await gated(b.name, b.input, perms, approved, opts, toolCtx).catch((e) => ({ output: String(e?.message ?? e), isError: true, label: startLabel({ type: "tool_use", ...b }) }));
        delete step.running;
        Object.assign(step, { label: run.label, output: run.output }, run.isError ? { isError: true } : {});
        opts.onStep?.(steps);
        return { output: run.output, isError: run.isError };
      },
    });
    if (out.answer) return { answer: out.answer, steps, calls: billed, log: out.log, ...(out.task ? { task: out.task } : {}) };
    if (!steps.length) throw new Error("No text in the answer.");
    const ran = steps.map((s) => s.label ?? s.tool).join("; ");
    return { answer: [...out.said, `(Stopped before finishing without a final reply. Tools it ran: ${ran}.)`].join("\n\n"), steps, calls: billed, log: out.log };
  } catch (err) {
    // Once tools have run, the turn is kept with a note of where it stopped, so the next message can pick it back up.
    if (opts.signal?.aborted || !steps.length) throw err;
    const turn = (err as TurnError).turn;
    const stopped = err instanceof Error ? err.message : String(err);
    const ran = steps.map((s) => s.label ?? s.tool).join("; ");
    const note = `(Stopped before finishing: ${stopped}. Tools it ran: ${ran}.)`;
    return { answer: [...(turn?.said ?? []), note].join("\n\n"), steps, calls: billed, log: turn?.log ?? [] };
  }
}

const textOf = (content: ReplyBlock[]) => content.filter((b) => b.type === "text").map((b) => b.text).join("");

/** Runs one tool call if the settings allow it, asking first when they say to. */
async function gated(name: string, input: Record<string, unknown>, perms: Permissions, approved: Set<string>, opts: TurnOptions, ctx: ToolContext) {
  // The web stand-ins: an OK turns the real tool on for the rest of this turn.
  if (name === "ask_web_search" || name === "ask_web_fetch") {
    const web = name.slice(4);
    const site = web === "web_fetch" ? siteOf(String(input.url ?? "")) : null;
    const what = web === "web_fetch" ? String(input.url ?? "") : `“${input.query ?? ""}”`;
    const label = web === "web_fetch" ? `asked to read ${what}` : `asked to search the web for ${what}`;
    if (web === "web_fetch" && !site) return { output: "That isn't a web address.", isError: true, label };
    const rule = decide(perms, web, input);
    const ok = rule === "allow" || (rule === "ask" && (await opts.approve?.({ tool: web, label: web === "web_fetch" ? `Read ${site}?` : "Search the web?", detail: what, ...(site ? { site } : {}) })));
    if (!ok) return { output: rule === "deny" ? "The user's settings block this." : "The user said no.", isError: true, label };
    approved.add(site ?? "web_search");
    return { output: `Allowed. ${web} is on now${site ? ` for ${site}` : ""}: call it.`, isError: false, label };
  }
  const rule = decide(perms, name, input);
  const label = name === "bash" ? `$ ${String(input.command ?? "").replace(/\s+/g, " ").slice(0, 80)}` : name;
  if (rule === "deny") return { output: "The user's settings block this tool.", isError: true, label };
  if (rule === "ask" && !(await opts.approve?.({ tool: name, label: name === "bash" ? "Run this command?" : name === "find_code" ? "Look up code in your files?" : "Search your past chats?", detail: name === "bash" ? String(input.command ?? "") : String(input.query ?? "") })))
    return { output: "The user said no to this.", isError: true, label };
  // A push or GitHub write inside the command asks on its own; `fresh` (workflow changes) asks even after "Always allow".
  // "Always allow" there remembers that one grant (repo + branch, or repo + action), not every GitHub write.
  const askGitHub = async (ask: { label: string; detail: string; grant?: string; fresh?: boolean; branch?: string }) => {
    const r = githubRule(perms, ask);
    if (r !== "ask") return r === "allow";
    return Boolean(await opts.approve?.({ tool: "github_write", ...ask }));
  };
  return runTool(name, input, { ...ctx, approve: opts.approve ? askGitHub : undefined });
}

function report(steps: Step[], opts: TurnOptions, step: Step) {
  steps.push(step);
  opts.onStep?.(steps);
}

/** A server tool's result as text: search hits as title and link, a fetched page's text, code's output; errors as errors. */
export function serverResult(content: unknown): Pick<Step, "output" | "isError"> {
  const c = content as Record<string, unknown> | Record<string, unknown>[] | undefined;
  if (Array.isArray(c)) return { output: c.map((r) => [r.title, r.url, r.page_age].filter(Boolean).join("\n")).join("\n\n") || "No results." };
  if (!c) return { output: "" };
  if (typeof c.error_code === "string") return { output: `Error: ${c.error_code}`, isError: true };
  const doc = c.content as { title?: string; source?: { type?: string; data?: string } } | undefined;
  if (c.type === "web_fetch_result") return { output: [c.url, doc?.title, doc?.source?.type === "text" ? doc.source.data : `(${doc?.source?.type ?? "unknown"} content)`].filter(Boolean).join("\n\n") };
  if ("stdout" in c || "stderr" in c) {
    const out = [String(c.stdout ?? ""), c.stderr ? `stderr:\n${c.stderr}` : "", c.return_code ? `exit code ${c.return_code}` : ""].filter(Boolean).join("\n");
    return { output: out, ...(c.return_code ? { isError: true } : {}) };
  }
  // Anything else: the result as JSON, without encrypted payloads nobody can read.
  return { output: JSON.stringify(c, (k, v) => (k.startsWith("encrypted") ? undefined : v), 2) };
}

/** What a call shows while it runs, before its tool names it. */
function startLabel(b: ReplyBlock): string {
  const input = b.input ?? {};
  if (b.name === "bash") return `$ ${String(input.command ?? "").replace(/\s+/g, " ").slice(0, 80)}`;
  if (b.name === "search_history") return `searching past chats for “${input.query ?? ""}”`;
  if (b.name === "ask_web_search") return `asking to search the web for “${input.query ?? ""}”`;
  if (b.name === "ask_web_fetch") return `asking to read ${input.url ?? "a page"}`;
  return String(b.name);
}

function serverLabel(b: ReplyBlock): string {
  const input = b.input ?? {};
  if (b.name === "web_search") return `searched the web for “${input.query ?? ""}”`;
  if (b.name === "web_fetch") return `read ${input.url ?? "a page"}`;
  if (b.name === "bash_code_execution") return `$ ${String(input.command ?? "").replace(/\s+/g, " ").slice(0, 80)} (Anthropic's sandbox)`;
  if (b.name === "code_execution") return `ran code: ${String(input.code ?? "").split("\n")[0]!.slice(0, 70)} (Anthropic's sandbox)`;
  if (b.name === "text_editor_code_execution") return `${input.command ?? "edit"} ${input.path ?? ""} (Anthropic's sandbox)`.replace(/\s+/g, " ");
  return String(b.name);
}
