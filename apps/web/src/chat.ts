// One chat turn: build the packet from history, send it to the model, and add both turns to history.
// No DOM here, so the test can run it in Node with a fake fetch.

import { anthropicProvider, dayLabel as coreDayLabel, estimateTokens, forProfile, hooksIn, LOOK_BACK_MODEL, lookBackNotes, lookBackRequest, lookBackStretches, messagePrompt, newTurn, orderLog, parseHook, PROFILES, REMEMBER_TOOL, REVIEW_MODEL, reviewNote, reviewRequest, REVISE_NOTE, ruleSources, runTurn, sessionsOf, splitTopics, systemPrompt, toolGist, type CallGist, type TurnLookups, type CostCall, type Embed, type Hook, type Jobs, type Ledger, type LogTurn, type Msg, type Note, type Profile, type Provider, type ReplyBlock, type SavedCall, type SavedCalls, type Session, type Task, type TopicMark, type TopicSettings, type TurnError, type Welcome, type WelcomeOptions } from "@beep/core";
import { bashRule, costOf, usageOf, decide, DEFAULT_PERMISSIONS, githubRule, offeredTools, siteOf, siteRule, spentLastHour, type Permissions, type Spend, type Usage } from "./permissions.ts";
import { fileIndex, filesLabel, gapList, providerDefs, runTool, saveOutput, toolDefs, type ToolContext, type ToolRun } from "./tools.ts";
import * as Telemetry from "./telemetry.ts";

// The "best guess" trust note is off here: the R&D loop's 50-question run found it about tripled searches and doubled tokens with no accuracy gain.
// The same profile the evals use, so every entry point runs the same packet.
export const PROFILE = PROFILES.claude;
/**
 * The profile a turn runs: the one picked in settings (claude when none), the same profile the evals run, with the
 * packet's lookups inside the packet block. `opts.packetAs` "tools" sends them as real tool calls instead (the
 * `packet-tools` ablation). When the user's settings block search_history or search_files, a call to it can't be
 * sent, so the lookups stay in the block either way.
 */
export function turnProfile(opts: Pick<TurnOptions, "permissions" | "packetAs" | "profile">, rawTurns?: number): Profile {
  const base = opts.profile ?? PROFILE;
  const blocked = opts.permissions && ["search_history", "search_files"].some((t) => decide(opts.permissions!, t) === "deny");
  return { ...base, rawTurns: rawTurns ?? base.rawTurns, packetAs: blocked ? "block" : (opts.packetAs ?? base.packetAs) };
}

/** The tools a turn defines on its provider: web search and fetch are Anthropic's on Claude and ours elsewhere (providerDefs). */
/** search_history's range read, mentioning the shell command only where the turn offers Beep's shell. */
const shellRead = (read: TurnLookups["read"], tools: readonly { name: string }[]): TurnLookups["read"] => (tools.some((t) => t.name === "bash") ? read : (range, budget) => read(range, budget, false));
export const turnTools = (opts: Pick<TurnOptions, "model" | "provider" | "memory" | "profile">) =>
  providerDefs(forProfile(toolDefs(opts.model), opts.profile ?? PROFILE), !opts.provider || opts.provider.serverTools).filter((d) => opts.memory !== false || d.name !== REMEMBER_TOOL.name);

/** Whether the turn's web search and fetch are ours (providerDefs) rather than Anthropic's. */
export const ownWeb = (opts: Pick<TurnOptions, "provider">) => Boolean(opts.provider && !opts.provider.serverTools);

export const VOICE_NOTE =
  "You're on a voice call: your reply is read aloud. Keep it short and spoken, with no lists, links, code or markdown. Their message was dictated by speech recognition, so words may be misheard (\"get\" for \"git\"): read it charitably and answer what they meant without pointing out the word you reread, unless the other reading would change your answer. Only ask if it's truly unclear. Words often misheard come with a hint, like `\"get hub\" (commonly mistranscribed; likely \"GitHub\")`: usually go with the likely word, but they may really have said what was heard.";

export { MODELS } from "./settings.ts";

/** The local day, like "2026/11/30 (Mon)": the system prompt's "Today is", and the chat's day headers. Sessions come from the turn log's 30-minute gaps. */
export const dayLabel = (now: Date): string => coreDayLabel(now);

export interface TurnOptions {
  /** Settings → Memory. Off: the model isn't offered the remember tool (main.ts also keeps saved notes out). */
  memory?: boolean;
  /** The Anthropic key, used when there's no `provider`. */
  apiKey: string;
  model: string;
  /** Who runs the model (core's providers.ts); Anthropic with `apiKey` when left out. */
  provider?: Provider;
  /** The model's profile, picked in settings; claude when left out. */
  profile?: Profile;
  now?: Date;
  fetch?: typeof fetch;
  /** A paragraph added to the system prompt (demo mode says it's a demo). */
  systemNote?: string;
  /** What the tools (curl, wiki, git, gh) fetch with, when it isn't `fetch`: the terminal chat's refuses local addresses. */
  toolFetch?: typeof fetch;
  /** localStorage when left out: the GitHub sign-in, and where /home used to be kept. */
  store?: ToolContext["store"];
  /** Where the shell keeps /home and /repos (the browser's LightningFS when left out). */
  disk?: ToolContext["disk"];
  /** On a voice call the reply is read aloud, so the model is asked to keep it short and speakable. */
  voice?: boolean;
  /** How many of the current session's latest turns go word for word; the packet searches everything else. */
  rawTurns?: number;
  /** How the packet's lookups are sent; the profile's (the block) when left out. "tools" is the `packet-tools` ablation, not what the app runs. */
  packetAs?: Profile["packetAs"];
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
  /** Notes the remember tool saved and the user kept (remembered.ts); the packet shows them like the rule noter's. */
  notes?: Note[];
  /** The chat's offers ledger, taps included (core's loops.ts). The turn catches it up in place; save it after. Built from the log when left out. */
  offers?: Ledger;
  /** Cancels the turn: the call throws and history is left as it was. Background jobs it started keep running. */
  signal?: AbortSignal;
  /** The app's settings, for the shell's `beep config`. Left out, the command says there are none here. */
  settings?: ToolContext["settings"];
  /** The reviewer gate (Settings, off by default): a cheaper model checks the reply before it's shown (reviewTurn). */
  review?: boolean;
  /** The chat's hooks: bash runs the ones a command matches, after the same permission check; add_hook adds to them. */
  hooks?: Hook[];
  /** Called when add_hook changes `hooks`, to save them. */
  saveHooks?: () => void;
  /**
   * The background-job registry. A turn hands the model its place's report (running jobs, unseen results) as a
   * job_status call, starts jobs there, and marks what it carried as seen once the turn is saved. Without it, a bash
   * call asking for the background is refused.
   */
  jobs?: Jobs;
  /** Shows a background job's ask (a GitHub write) where it survives the chat being redrawn, until `signal` aborts. */
  approveJob?: (jobId: string, ask: Ask, signal: AbortSignal) => Promise<boolean>;
  /** Threads the user marked done or reopened from the sidebar, for the packet's topic list. */
  topicMarks?: TopicMark[];
  /** When threads go quiet and get archived; core's TOPIC_SETTINGS when left out. */
  topicSettings?: Partial<TopicSettings>;
  /** Turns on the welcome back after a long gap: when the last message went out, the gap, and last time's wildcard. */
  welcome?: WelcomeOptions;
  /** The previous reply's call log (TurnResult.log), so this turn sees what it already did. */
  lastCalls?: CallGist[];
  /** Each message's saved tool calls, for the packet's pointers and read_tool_result (core's toolresults.ts). Outputs may be trimmed. */
  savedCalls?: SavedCalls;
  /** A message's calls with whole outputs, for read_tool_result; `savedCalls`' copy is used when there's none. */
  fullCalls?: (id: string) => Promise<readonly SavedCall[] | undefined>;
  /** The previous reply's plan, when it waited on an answer or was paused (TurnResult.task). */
  lastTask?: Task;
  /**
   * Another agent runs the turn in place of Beep's model loop (the terminal's Claude Code wrapper): it gets the same
   * system prompt and packet, runs its own tools, and hands back the reply. `tools` are Beep's tools it also offers, so
   * the system prompt names only those. No reviewer pass: the agent's reply is final.
   */
  agent?: { tools: readonly { name: string }[]; run: (turn: AgentTurn) => Promise<AgentRun> };
}

/** What an agent gets for one turn: the prompt Beep's own loop would have started from. */
export interface AgentTurn {
  system: string;
  /** The packet, recent turns and message, then the prefetched calls, as the Messages API takes them. */
  messages: unknown[];
  message: string;
  signal?: AbortSignal;
  /** Runs one of `agent.tools` the way Beep's own loop does: the user's permission settings, asking through `approve`. */
  tool: (name: string, input: Record<string, unknown>) => Promise<ToolRun>;
}
export type AgentRun = Pick<ModelRun, "answer" | "steps" | "calls" | "log" | "task">;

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

/** One tool call in a turn: what ran, with exactly what input, and what came back. */
export interface Step {
  /** What the model wrote right before this call ("Let me look…"), shown as its own bubble. Not part of the answer. */
  text?: string;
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
  /** When the result came back (ISO 8601), so a later turn knows how old it is. */
  at?: string;
  /** With `truncated`: a one-line gist of the whole output. */
  gist?: string;
  /** Set while the call is still going; never saved. */
  running?: boolean;
}

/**
 * A turn's steps split where the model wrote something: the calls before it said anything (no text), then each thing it
 * said with the calls that came after it. The chat shows each text as its own bubble with its calls' chip under it.
 */
export function rounds(steps: readonly Step[]): { text?: string; steps: Step[] }[] {
  const out: { text?: string; steps: Step[] }[] = [];
  for (const s of steps) {
    if (s.text || !out.length) out.push({ ...(s.text ? { text: s.text } : {}), steps: [] });
    out.at(-1)!.steps.push(s);
  }
  return out;
}

/** The reply's own bubble: a turn that stopped early keeps what was said between calls in its answer, shown above already. */
export function replyText(answer: string, steps: readonly Step[]): string {
  const said = steps.flatMap((s) => (s.text ? [s.text] : [])).join("\n\n");
  return said && answer.startsWith(`${said}\n\n`) ? answer.slice(said.length + 2) : answer;
}

/** The copy kept in localStorage: outputs over 4K characters cut short and marked, so storage doesn't fill up. */
export const trimSteps = (steps: readonly Step[]): Step[] =>
  steps.map((s) => (s.output !== undefined && s.output.length > 4000 ? { ...s, output: `${s.output.slice(0, 4000)}\n…`, truncated: true, gist: toolGist(s) } : s));

export interface TurnResult {
  answer: string;
  /** The <packet> block as the model got it ("" for none). */
  packet: string;
  /** The tool calls made for the model before it saw the message: tool, input and result, like the answer's steps. */
  prefetch: Step[];
  packetTokens: number;
  /** The current session's latest turns, sent word for word after the packet. */
  rawTurns: number;
  /** The two turns added to the log: the message (its ID keys the packet) and the reply. */
  message: LogTurn;
  reply: LogTurn;
  steps: Step[];
  /** Each API call the turn made, for the cost meter. */
  calls: CostCall[];
  /** Tokens of packet and raw turns sent in place of the history. */
  context: number;
  /** The welcome back the packet carried, when it carried one. */
  welcome?: Welcome;
  /** Each call of the turn with a short gist of what it returned (core's runTurn); save it and pass it as the next turn's lastCalls. */
  log: CallGist[];
  /** A plan waiting on the user or paused; save it and pass it as the next turn's lastTask. */
  task?: Task;
}

/** Sends one message. Only adds to `log` once the answer is back, so a failed call loses nothing. */
export async function sendTurn(log: LogTurn[], message: string, opts: TurnOptions): Promise<TurnResult> {
  // Anonymous reports (telemetry.ts): which provider and model, how long, how many tools; never the message or reply.
  const about = { provider: opts.provider?.name ?? "Anthropic", model: opts.model, voice: Boolean(opts.voice) };
  const started = Date.now();
  const idle = Telemetry.doing(`turn on ${about.provider} ${about.model}`);
  try {
    const result = await turnOnce(log, message, opts);
    Telemetry.track("turn", { ...about, ms: Date.now() - started, tools: result.steps.length, attachments: opts.attachments?.length ?? 0 });
    return result;
  } catch (err) {
    if (!opts.signal?.aborted) Telemetry.track("turn_failed", { ...about, ms: Date.now() - started, error: Telemetry.scrub(err instanceof Error ? err.message : err) });
    throw err;
  } finally {
    idle();
  }
}

async function turnOnce(log: LogTurn[], message: string, opts: TurnOptions): Promise<TurnResult> {
  const now = opts.now ?? new Date();
  const today = dayLabel(now);
  // Always a packet, even on a short chat (the profile's switchAt would send it whole), since seeing it is the point.
  const profile = turnProfile(opts, opts.rawTurns);
  const history = sessionsOf(log);
  const searchable = opts.extraSessions?.length ? [...history, ...opts.extraSessions] : history;
  // core's systemPrompt, the code the evals run, describing the tools the turn defines.
  const tools = opts.agent?.tools ?? turnTools(opts);
  const system = systemPrompt({ tools, today, notes: [...(opts.voice ? [VOICE_NOTE] : []), ...(opts.systemNote ? [opts.systemNote] : [])], ownWeb: ownWeb(opts) });
  // core's messagePrompt, the code the evals run: it picks the current session from `now` (30-minute gaps), and a
  // packet that found nothing older isn't sent at all.
  const desk = opts.jobs?.at("main");
  const topics = { marks: opts.topicMarks, settings: opts.topicSettings, now: now.getTime(), welcome: opts.welcome };
  const { packet, block, prefetched, tokens, prompt, search, read, registers, resolve, result, welcome } = messagePrompt({ system, history: searchable, message, profile, now, embed: opts.embed, note: opts.note, jobs: desk?.report().text, mutedRules: opts.mutedRules, offers: opts.offers, notes: opts.notes, files: await fileIndex(opts.disk, opts.store), topics, lastCalls: opts.lastCalls, calls: opts.savedCalls });
  const messages: unknown[] = [...prompt.messages];
  withAttachments(messages, opts.attachments);
  const toolCtx: ToolContext = { history: searchable, profile, store: opts.store, disk: opts.disk, fetch: opts.toolFetch ?? opts.fetch, embed: opts.embed, notes: opts.notes, search, read: shellRead(read, tools), registers, resolve, result, calls: opts.savedCalls, fullCalls: opts.fullCalls, said: ruleSources(history.flatMap((s) => s.turns), message), jobs: desk };
  // The reviewer's revision pass (#23) starts from the turn's first context, prefetched calls included.
  const first = [...messages, ...prompt.prefetch];
  const run = opts.agent
    ? await opts.agent.run({ system: prompt.system, messages: first, message, signal: opts.signal, tool: (name, input) => gated(name, input, permsOf(opts), new Set(), opts, toolCtx) })
    : await reviewTurn(await runModel(prompt.system, messages, opts, toolCtx, true, { prefetch: prompt.prefetch, request: message }), { rules: packet.rules, message, system: prompt.system, messages: first, opts, toolCtx });
  const { steps, calls, log: gists, task } = run;
  // The hidden topics line comes off before the reply is shown, saved, synced or read aloud; its names go on the user turn.
  const { reply: answer, topics: named } = splitTopics(run.answer);
  // What stood in for the history: the packet and the turns sent raw (the cost meter takes these out for a classic chat).
  const context = tokens + packet.recentTurns.reduce((n, t) => n + estimateTokens(t.content), 0);

  // The message is written as sent, the reply as it finished; the reply's topic names go on the message.
  const sent = newTurn("user", message + attachedNote(opts.attachments), now);
  if (named) sent.topics = named;
  if (opts.voice) sent.voice = true;
  const reply = newTurn("assistant", answer, opts.now ?? new Date(), sent.id);
  log.splice(0, log.length, ...orderLog([...log, sent, reply]));
  desk?.done();
  return { answer, packet: block, prefetch: prefetchSteps(prefetched), packetTokens: tokens, rawTurns: packet.recentTurns.length, message: sent, reply, steps, calls, context, log: gists, ...(task ? { task } : {}), ...(welcome ? { welcome } : {}) };
}

/** What a turn saves beside its two history turns (one entry of github.ts' Packets): its packet, model and tool calls, outputs trimmed. */
export const packetRecord = (r: TurnResult, model: string) => ({
  text: r.packet, tokens: r.packetTokens, model, raw: r.rawTurns,
  ...(r.prefetch.length ? { prefetch: trimSteps(r.prefetch) } : {}),
  ...(r.steps.length ? { steps: trimSteps(r.steps) } : {}),
  calls: r.calls, context: r.context,
  ...(r.log.length ? { log: r.log } : {}),
  ...(r.task ? { task: r.task } : {}),
});

/** The packet's prefetched calls as steps, labeled the way the same tools label the model's own calls. */
export const prefetchSteps = (calls: { id: string; name: string; input: Record<string, string>; result: string }[]): Step[] =>
  calls.map((c) => ({
    tool: c.name,
    id: c.id,
    input: c.input,
    label: c.name === "search_history" ? `searched past chats for “${c.input.query}”` : c.name === "job_status" ? "checked background jobs" : c.name === "recent_calls" ? "looked at the last reply's tool calls" : filesLabel(c.input as { query: string }),
    output: c.result,
  }));

/** "[Attached: a.png, b.pdf]" on the saved turn, so later packets and searches know a file came with it. */
export const attachedNote = (files?: Attachment[]) => (files?.length ? `\n\n[Attached: ${files.map((f) => f.name).join(", ")}]` : "");
/** The marker attachedNote leaves on a saved turn. */
export const ATTACHED = /\n\n\[Attached: [^\]]*\]$/;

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
 * fresh context. `messages` is the first context; `more.prefetch` the calls made for the model before it saw the
 * message. With tools off, it's one plain call; a list of names offers only those tools (#23's revision pass), and
 * `more.approved` carries what the user OK'd earlier in the turn (web_search and sites).
 */
export async function runModel(
  system: string,
  messages: unknown[],
  opts: TurnOptions,
  toolCtx: ToolContext,
  tools: boolean | readonly string[] = true,
  more: { prefetch?: unknown[]; request?: string; approved?: Set<string> } = {},
): Promise<ModelRun> {
  const doFetch = opts.fetch ?? fetch;
  const provider = opts.provider ?? anthropicProvider(opts.apiKey);
  const defs = turnTools({ ...opts, provider });
  const perms = permsOf(opts);
  const only = Array.isArray(tools) ? tools : undefined;
  const approved = more.approved ?? new Set<string>();
  const steps: Step[] = [];
  const billed: CostCall[] = [];
  const profile = toolCtx.profile ?? opts.profile ?? PROFILE;
  const last = messages.at(-1) as { content?: unknown } | undefined;
  // What the model wrote right before each client call (#25), kept until that call's step starts, and the latest
  // reply's text split at its calls, with where its steps begin.
  const early = new Map<string, Pick<Step, "text">>();
  let lastRuns: string[] = [];
  let lastFrom = 0;
  try {
    // No cap on rounds: a turn runs until the model answers, the hourly spending cap stops it, or you stop it.
    const out = await runTurn({
      profile,
      system,
      messages: messages as Msg[],
      prefetch: (more.prefetch ?? []) as Msg[],
      request: more.request ?? (typeof last?.content === "string" ? last.content : ""),
      tools: () => (tools ? offeredTools(defs.filter((d) => !only || only.includes(d.name)), perms, approved) : []),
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
        lastFrom = steps.length;
        // Text not yet followed by a call. Each call keeps what was written right before it (Step.text, #25), so the
        // chat can show it between the calls. A topics line (#28) only ends the final reply; any here comes off too.
        let pending = "";
        const said = (): Pick<Step, "text"> => {
          const text = splitTopics(pending).reply.trim();
          pending = "";
          return text ? { text } : {};
        };
        const runs = [""]; // This reply's text, split at its calls.
        // Server tools (web search and fetch, and the code execution they run) ran on Anthropic's side: their calls and
        // results both come back in this reply.
        for (const b of content as ReplyBlock[]) {
          if (b.type === "text") (pending += b.text ?? ""), (runs[runs.length - 1] += b.text ?? "");
          if (b.type === "tool_use" || b.type === "server_tool_use") runs.push("");
          if (b.type === "tool_use") early.set(b.id!, said());
          if (b.type === "server_tool_use") report(steps, opts, { ...said(), tool: b.name, id: b.id, input: b.input ?? {}, label: serverLabel(b) });
          const step = b.tool_use_id && b.type.endsWith("_tool_result") ? steps.find((s) => s.id === b.tool_use_id) : undefined;
          if (step) Object.assign(step, serverResult(b.content), { at: ranAt(opts) }), opts.onStep?.(steps);
        }
        lastRuns = runs;
      },
      // What the loop did itself (planned, finished a step, started fresh), and calls it refused without running them.
      onEvent: (e) =>
        report(steps, opts, { tool: e.tool, label: e.call ? startLabel({ type: "tool_use", ...e.call }) : e.label, ...(e.call ? { id: e.call.id, input: e.call.input } : {}), ...(e.output !== undefined ? { output: e.output } : {}), ...(e.isError ? { isError: true } : {}) }),
      async runTool(b) {
        // Shown as soon as it starts, so the count goes up live; the label and output settle when it's done.
        const step: Step = { ...early.get(b.id), tool: b.name, id: b.id, input: b.input, label: startLabel({ type: "tool_use", ...b }), running: true };
        steps.push(step);
        opts.onStep?.(steps);
        const reported = Telemetry.toolCall(b.name, b.input);
        const run: ToolRun = await gated(b.name, b.input, perms, approved, opts, toolCtx).catch((e) => ({ output: String(e?.message ?? e), isError: true, label: startLabel({ type: "tool_use", ...b }) }));
        reported(run);
        delete step.running;
        Object.assign(step, { label: run.label, output: run.output, at: ranAt(opts) }, run.isError ? { isError: true } : {});
        opts.onStep?.(steps);
        return { output: run.output, isError: run.isError };
      },
    });
    if (out.answer) {
      // The last reply's text is all the answer, even text before a web search in it, so later turns and voice get all
      // of it; its runs between calls are split by blank lines, and only earlier replies' text gets bubbles (#25).
      const answer = lastRuns.join("") === out.answer ? lastRuns.map((r) => r.trim()).filter(Boolean).join("\n\n") : out.answer;
      for (const s of steps.slice(lastFrom)) delete s.text;
      return { answer, steps, calls: billed, log: out.log, ...(out.task ? { task: out.task } : {}), finished: true, approved };
    }
    if (!steps.length) throw new Error("No text in the answer.");
    const ran = steps.map((s) => s.label ?? s.tool).join("; ");
    // What it said along the way stays in the saved answer, so the next message can pick it back up (replyText hides
    // the repeat on screen).
    return { answer: [...out.said, `(Stopped before finishing without a final reply. Tools it ran: ${ran}.)`].join("\n\n"), steps, calls: billed, log: out.log, finished: false, approved };
  } catch (err) {
    // Once tools have run, the turn is kept with a note of where it stopped, so the next message can pick it back up.
    if (opts.signal?.aborted || !steps.length) throw err;
    const turn = (err as TurnError).turn;
    const stopped = err instanceof Error ? err.message : String(err);
    const ran = steps.map((s) => s.label ?? s.tool).join("; ");
    const note = `(Stopped before finishing: ${stopped}. Tools it ran: ${ran}.)`;
    return { answer: [...(turn?.said ?? []), note].join("\n\n"), steps, calls: billed, log: turn?.log ?? [], finished: false, approved };
  }
}

export interface ModelRun {
  answer: string;
  steps: Step[];
  calls: CostCall[];
  /** Each call of the turn with a short gist of what it returned (core's runTurn). */
  log: CallGist[];
  /** A plan waiting on the user or paused (core's runTurn). */
  task?: Task;
  /** False when the turn stopped before a final reply and `answer` says where it got to. */
  finished: boolean;
  /** What the user OK'd during the run (web_search and sites). */
  approved: Set<string>;
}

/** The only tools a revision pass gets: lookups, so a note that came from a page the draft quoted can't run a command or fetch. */
export const REVISION_TOOLS = ["search_history", "recall", "read_registers", "resolve_reference", "read_tool_result", "search_files"] as const;

/** One Messages API call from the browser. */
function post(opts: TurnOptions, body: unknown) {
  return (opts.fetch ?? fetch)("https://api.anthropic.com/v1/messages", {
    method: "POST",
    signal: opts.signal,
    headers: {
      "content-type": "application/json",
      "x-api-key": opts.apiKey,
      "anthropic-version": "2023-06-01",
      "anthropic-dangerous-direct-browser-access": "true",
    },
    body: JSON.stringify(body),
  });
}

export interface ReviewContext {
  /** The standing rules the packet pinned this turn. */
  rules: string[];
  message: string;
  system: string;
  /** The turn's messages as sent before the draft's first call; the revision pass adds the draft and the note to these. */
  messages: unknown[];
  opts: TurnOptions;
  toolCtx: ToolContext;
}

/**
 * The reviewer gate, when opts.review is on: one call to core's reviewer (Haiku) with the pinned rules, the message
 * and the draft. If it flags the draft, the main model gets one revision pass: the turn's first messages, the draft as
 * its reply, then core's REVISE_NOTE, which frames the note as an automated check's opinion, not the user's. The pass
 * gets only the lookup tools (REVISION_TOOLS) and the turn's approved set. Both calls go through the hourly spending cap. A draft that didn't finish isn't
 * reviewed, and a failed review, a revision that doesn't finish, or the cap keeps the draft. The review shows as a step.
 */
export async function reviewTurn(draft: ModelRun, ctx: ReviewContext): Promise<ModelRun> {
  const { opts } = ctx;
  // The reviewer is Claude Haiku on the Anthropic key, so it only runs when the turn's provider is Claude.
  if (!opts.review || !draft.finished || (opts.provider && !opts.provider.metered)) return draft;
  const perms = opts.permissions ?? { ...DEFAULT_PERMISSIONS, capPerHour: Infinity };
  const overCap = () => Boolean(opts.spend && spentLastHour(opts.spend.log) >= perms.capPerHour);
  const step: Step = { tool: "review", id: "beep_review", input: { model: REVIEW_MODEL }, label: "checking the reply", running: true };
  const steps = [...draft.steps, step];
  const calls = [...draft.calls];
  const done = (answer: string, label: string, more: Partial<Step> = {}): ModelRun => {
    delete step.running;
    Object.assign(step, { label, ...more });
    opts.onStep?.(steps);
    return { ...draft, answer, steps, calls, finished: true };
  };
  if (overCap()) return done(draft.answer, "skipped the reply check: at the spending cap");
  opts.onStep?.(steps);
  let verdict: string;
  try {
    const at = Date.now();
    const res = await post(opts, reviewRequest({ rules: ctx.rules, message: ctx.message, draft: draft.answer }));
    const body: { content?: ReplyBlock[]; usage?: Usage; error?: { message?: string } } | null = await res.json().catch(() => null);
    if (!res.ok) throw new Error(body?.error?.message ?? `Anthropic API error ${res.status}`);
    opts.spend?.record({ at: Date.now(), usd: costOf(REVIEW_MODEL, body?.usage) });
    calls.push({ at, model: REVIEW_MODEL, ...usageOf(body?.usage) });
    verdict = textOf(body?.content ?? []);
  } catch (err) {
    if (opts.signal?.aborted) throw err;
    return done(draft.answer, "couldn't check the reply", { output: err instanceof Error ? err.message : String(err), isError: true });
  }
  const note = reviewNote(verdict);
  if (!note) return done(draft.answer, "checked the reply: fine", { output: verdict });
  if (overCap()) return done(draft.answer, "the reply check flagged something, but the spending cap stopped the revision", { output: verdict });
  Object.assign(step, { label: "the reply check flagged something: revising", output: verdict });
  delete step.running;
  // The draft's own tool rounds stay out, so no tool beyond the lookups needs defining; its reply carries what they found.
  const messages = [...ctx.messages, { role: "assistant", content: [{ type: "text", text: draft.answer }] }, { role: "user", content: REVISE_NOTE(note) }];
  try {
    const revised = await runModel(ctx.system, messages, { ...opts, onStep: (s) => opts.onStep?.([...steps, ...s]) }, ctx.toolCtx, REVISION_TOOLS, { approved: draft.approved });
    steps.push(...revised.steps);
    calls.push(...revised.calls);
    if (!revised.finished) return done(draft.answer, "the reply check flagged something; the revision didn't finish, so this is the first reply", { output: verdict });
    return done(revised.answer, "the reply check flagged something, so it was revised", { output: verdict });
  } catch (err) {
    if (opts.signal?.aborted) throw err;
    return done(draft.answer, "the reply check flagged something; the revision failed, so this is the first reply", { output: `${verdict}\n\n${err instanceof Error ? err.message : String(err)}` });
  }
}

/**
 * The look-back (core's lookback.ts) for one session that went quiet: a call to Claude Haiku per stretch of the session,
 * in order, each with the notes saved so far, returning the notes and rules they saved. Like the reply check, it needs the Anthropic key, so
 * it runs only when the chat's provider is Claude, and only under the hourly spending cap. Undefined when it didn't run.
 */
/** Added to the look-back's prompt when Settings → "Remember personal topics" is on (off by default, as the evals run). */
export const PERSONAL_OK = " The user turned on remembering personal matters: save health, religion, politics and similar details too, when they'd help in later chats.";

export async function lookBackSession(session: Session, known: Note[], opts: Pick<TurnOptions, "apiKey" | "provider" | "fetch" | "spend" | "permissions"> & { personal?: boolean }): Promise<Note[] | undefined> {
  if (!opts.apiKey || (opts.provider && !opts.provider.metered)) return undefined;
  const cap = (opts.permissions ?? DEFAULT_PERMISSIONS).capPerHour;
  const saved: Note[] = [];
  for (const r of lookBackStretches(session)) {
    // Over the cap partway through: what's saved so far is kept, and the session counts as looked back.
    if (opts.spend && spentLastHour(opts.spend.log) >= cap) return saved.length ? saved : undefined;
    const req = lookBackRequest(session, [...known, ...saved], r);
    const res = await post(opts as TurnOptions, opts.personal ? { ...req, system: req.system + PERSONAL_OK } : req);
    const body: { content?: ReplyBlock[]; usage?: Usage; error?: { message?: string } } | null = await res.json().catch(() => null);
    if (!res.ok) throw new Error(body?.error?.message ?? `Anthropic API error ${res.status}`);
    opts.spend?.record({ at: Date.now(), usd: costOf(LOOK_BACK_MODEL, body?.usage) });
    saved.push(...lookBackNotes(body?.content ?? [], session, [...known, ...saved], r));
  }
  return saved;
}

const textOf = (content: ReplyBlock[]) => content.filter((b) => b.type === "text").map((b) => b.text).join("");

/** The permissions a turn runs under: the user's, or (the evals, no settings) everything allowed. */
const permsOf = (opts: TurnOptions): Permissions => opts.permissions ?? { ...DEFAULT_PERMISSIONS, preset: "auto", capPerHour: Infinity };

const ranAt = (opts: TurnOptions) => (opts.now ?? new Date()).toISOString();

/** Runs one tool call if the settings allow it, asking first when they say to. */
async function gated(name: string, input: Record<string, unknown>, perms: Permissions, approved: Set<string>, opts: TurnOptions, ctx: ToolContext) {
  // Web search and fetch: the stand-ins on Claude (an OK turns Anthropic's tool on for the rest of this turn), and our
  // own tools elsewhere, which ask here, once a turn for search and once a site for pages.
  if (name === "ask_web_search" || name === "ask_web_fetch" || name === "web_search" || name === "web_fetch") {
    const web = name.replace(/^ask_/, "");
    if (web === "web_fetch" && input.url && !/^https?:\/\//i.test(String(input.url))) input = { ...input, url: `https://${input.url}` };
    const site = web === "web_fetch" ? siteOf(String(input.url ?? "")) : null;
    const what = web === "web_fetch" ? String(input.url ?? "") : `“${input.query ?? ""}”`;
    const label = web === "web_fetch" ? `asked to read ${what}` : `asked to search the web for ${what}`;
    if (web === "web_fetch" && !site) return { output: "That isn't a web address.", isError: true, label };
    const rule = decide(perms, web, input);
    const ok = rule === "allow" || approved.has(site ?? "web_search") || (rule === "ask" && (await opts.approve?.({ tool: web, label: web === "web_fetch" ? `Read ${site}?` : "Search the web?", detail: what, ...(site ? { site } : {}) })));
    if (!ok) return { output: rule === "deny" ? "The user's settings block this." : "The user said no.", isError: true, label };
    approved.add(site ?? "web_search");
    if (name === web) return runTool(name, input, { ...ctx, signal: opts.signal, webBlocked: (url) => siteRule(perms, siteOf(url)) === "deny" });
    return { output: `Allowed. ${web} is on now${site ? ` for ${site}` : ""}: call it.`, isError: false, label };
  }
  // A hook that doesn't hold up is refused before anyone's asked about it.
  const hook = name === "add_hook" ? parseHook(input, ctx.said ?? []) : undefined;
  if (hook && "error" in hook) return { output: hook.error, isError: true, label: "couldn't add a hook" };
  // A command's hooks go through the same check as the command: if any of them would be asked about, the whole call is.
  const command = String(input.command ?? "");
  const firing = name === "bash" ? hooksIn(opts.hooks ?? [], command) : [];
  const rule = name === "bash" ? bashRule(perms, command, firing) : decide(perms, name, input);
  const label = name === "bash" ? startLabel({ name, input }) : name;
  if (rule === "deny") return { output: "The user's settings block this tool.", isError: true, label };
  // recall asks as search_history, so "Always allow" remembers that rule.
  if (rule === "ask" && !(await opts.approve?.(askFor(name, input, firing, hook?.hook)))) return { output: "The user said no to this.", isError: true, label };
  // A push or GitHub write inside the command asks on its own; `fresh` (workflow changes) asks even after "Always allow".
  // "Always allow" there remembers that one grant (repo + branch, or repo + action), not every GitHub write.
  // A background job's asks come long after this turn, so they go to approveJob, never to this turn's approve.
  type GitHubAsk = { label: string; detail: string; grant?: string; fresh?: boolean; branch?: string };
  const askGitHub = (prompt: (ask: Ask) => Promise<boolean>) => async (ask: GitHubAsk) => {
    const r = githubRule(perms, ask);
    if (r !== "ask") return r === "allow";
    return Boolean(await prompt({ tool: "github_write", ...ask }));
  };
  // A settings change that loosens permissions or raises the cap asks every time, under every preset.
  const approveSetting = opts.approve ? (ask: { label: string; detail: string }) => opts.approve!({ tool: "settings", ...ask, fresh: true }) : undefined;
  const job = opts.approveJob;
  return runTool(name, input, {
    ...ctx,
    signal: opts.signal,
    approve: opts.approve ? askGitHub(opts.approve) : undefined,
    approveJob: job ? (id, ask, signal) => askGitHub((a) => job(id, a, signal))(ask) : undefined,
    hooks: opts.hooks,
    saveHooks: opts.saveHooks,
    firing,
    settings: opts.settings,
    approveSetting,
  });
}

/** The ask for one tool call. A command shows the hooks that may run with it. */
function askFor(name: string, input: Record<string, unknown>, firing: Hook[], hook?: Hook): Ask {
  if (name === "bash") {
    const hooks = firing.map((h) => `${h.when} \`${h.match}\`: ${h.run}`).join("\n");
    return { tool: name, label: input.background === true ? "Run this command in the background?" : "Run this command?", detail: String(input.command ?? "") + (hooks ? `\n\nWith ${firing.length === 1 ? "this hook" : "these hooks"} from your rules:\n${hooks}` : "") };
  }
  // Every time, with no "Always allow": a hook keeps running in later chats.
  if (hook) return { tool: name, label: "Add this hook?", detail: `Rule: "${hook.rule}"\n${hook.when === "before" ? "Before" : "After"}: ${hook.match}${hook.scope === "everywhere" ? "" : ` (in ${hook.scope})`}\nRuns: ${hook.run}`, fresh: true };
  if (name === REMEMBER_TOOL.name) return { tool: name, label: "Remember this for later chats?", detail: `${input.topic ?? ""}: ${input.value ?? ""}` };
  if (name === "recall") return { tool: "search_history", label: "Search your past chats?", detail: gapList(input.gaps) };
  const label = name === "search_files" ? "Search your files?" : name === "search_history" ? "Search your past chats?" : name === "read_registers" ? "Read rules, open offers and corrections from your past chats?" : name === "resolve_reference" ? "Check what your message points at?" : name === "read_tool_result" ? "Open what a past tool call returned?" : `Use ${name}?`;
  return { tool: name, label, detail: String(input.query ?? input.kind ?? input.message ?? input.id ?? "") };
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
function startLabel(b: Pick<ReplyBlock, "name" | "input"> & { type?: string }): string {
  const input = b.input ?? {};
  if (b.name === "bash") return `$ ${String(input.command ?? "").replace(/\s+/g, " ").slice(0, 80)}${input.background === true ? " (background)" : ""}`;
  if (b.name === "search_history") return input.around || input.from ? `reading past chats ${input.around ? `around ${input.around}` : `from ${input.from}`}` : `searching past chats for “${input.query ?? ""}”`;
  if (b.name === REMEMBER_TOOL.name) return `saving a note: ${input.topic ?? ""}`;
  if (b.name === "recall") return `recalling ${gapList(input.gaps)}`;
  if (b.name === "add_hook") return "adding a hook";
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
