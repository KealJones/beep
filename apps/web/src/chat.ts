// One chat turn: build the packet from history, send it to Claude, and add both turns to history.
// No DOM here, so the test can run it in Node with a fake fetch.

import { estimateTokens, LAST_ROUND_NOTE, messagePrompt, PROFILES, REVIEW_MODEL, reviewNote, reviewRequest, REVISE_NOTE, withNote, type CostCall, type Embed, type Profile, type Session } from "@beep/core";
import { costOf, usageOf, decide, DEFAULT_PERMISSIONS, githubRule, offeredTools, siteOf, spentLastHour, type Permissions, type Spend, type Usage } from "./permissions.ts";
import { codeIndex, gapList, runTool, toolDefs, type ToolContext } from "./tools.ts";

// The "best guess" trust note is off here: the R&D loop's 50-question run found it about tripled searches and doubled tokens with no accuracy gain.
// The same profile the evals use, so every entry point runs the same packet.
export const PROFILE = PROFILES.claude;
/**
 * The profile a turn runs: the claude profile the evals run, whose packet lookups arrive as real tool calls the model
 * can judge and run again. When the user's settings block search_history or find_code, a call to it can't be sent, so
 * the lookups go back in the packet block.
 */
export function turnProfile(opts: Pick<TurnOptions, "permissions">, rawTurns = PROFILE.rawTurns): Profile {
  const blocked = opts.permissions && ["search_history", "find_code"].some((t) => decide(opts.permissions!, t) === "deny");
  return { ...PROFILE, rawTurns, ...(blocked ? { packetAs: "block" as const } : {}) };
}


export const SYSTEM =
  "You are a helpful assistant in a long-running chat with the user. Each message comes with a packet of what seemed relevant from your past chats with them. Use it when it helps. If it doesn't say and you don't know, say so instead of guessing. You also have tools: a bash shell (with git and gh) whose /home and /repos files stay in this browser, a search of all your past chats, and web search and fetch. Web search and fetch can run code in Anthropic's own sandbox: that's a different computer from your bash shell, so files made there aren't in your /home, /repos or /tmp. Write like you're texting a friend: plain and conversational, no headings or tables.";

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
  apiKey: string;
  model: string;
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
  /** The reviewer gate (Settings, off by default): a cheaper model checks the reply before it's shown (reviewTurn). */
  review?: boolean;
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
}

/** Sends one message. Only changes `history` once the answer is back, so a failed call loses nothing. */
export async function sendTurn(history: Session[], message: string, opts: TurnOptions): Promise<TurnResult> {
  const today = dayLabel(opts.now ?? new Date());
  // Always a packet, even on a short chat (the profile's switchAt would send it whole), since seeing it is the point.
  const profile = turnProfile(opts, opts.rawTurns);
  const searchable = opts.extraSessions?.length ? [...history, ...opts.extraSessions] : history;
  // core's messagePrompt, the code the evals run: a packet that found nothing older isn't sent at all.
  const system = `${SYSTEM}${opts.voice ? `\n\n${VOICE_NOTE}` : ""}\n\nToday is ${today}.`;
  const { packet, block, prefetched, tokens, prompt, search, code } = messagePrompt({ system, history: searchable, message, profile, currentSessionId: today, embed: opts.embed, note: opts.note, mutedRules: opts.mutedRules, code: await codeIndex(opts.disk, opts.store) });
  const messages: unknown[] = [...prompt.messages];
  withAttachments(messages, opts.attachments);
  messages.push(...prompt.prefetch);
  const toolCtx: ToolContext = { history: searchable, profile, store: opts.store, disk: opts.disk, fetch: opts.fetch, embed: opts.embed, search, code };
  const first = [...messages];
  const { answer, steps, calls } = await reviewTurn(await runModel(prompt.system, messages, opts, toolCtx), { rules: packet.rules, message, system: prompt.system, messages: first, opts, toolCtx });
  // What stood in for the history: the packet and the turns sent raw (the cost meter takes these out for a classic chat).
  const context = tokens + packet.recentTurns.reduce((n, t) => n + estimateTokens(t.content), 0);

  let session = history.find((s) => s.id === today);
  if (!session) history.push((session = { id: today, date: today, turns: [] }));
  session.turns.push({ role: "user", content: message + attachedNote(opts.attachments) }, { role: "assistant", content: answer });
  return { answer, packet: block, prefetch: prefetchSteps(prefetched), packetTokens: tokens, rawTurns: packet.recentTurns.length, sessionId: today, turn: session.turns.length - 2, steps, calls, context };
}

/** The packet's prefetched calls as steps, labeled the way the same tools label the model's own calls. */
export const prefetchSteps = (calls: { id: string; name: string; input: { query: string }; result: string }[]): Step[] =>
  calls.map((c) => ({
    tool: c.name,
    id: c.id,
    input: c.input,
    label: c.name === "search_history" ? `searched past chats for “${c.input.query}”` : `looked up code for “${c.input.query.replace(/\s+/g, " ").slice(0, 60)}”`,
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
 * The model loop: calls the API, runs tools (asking first where the settings say to), and goes back until it answers.
 * `messages` grows as it goes. With tools off, it's one plain call; a list of names offers only those tools.
 * `approved` holds what the user OK'd this turn (web_search and sites), so a later pass of the same turn keeps it.
 */
export async function runModel(system: string, messages: unknown[], opts: TurnOptions, toolCtx: ToolContext, tools: boolean | readonly string[] = true, approved = new Set<string>()): Promise<ModelRun> {
  const perms = opts.permissions ?? { ...DEFAULT_PERMISSIONS, preset: "auto" as const, capPerHour: Infinity };
  const only = Array.isArray(tools) ? tools : undefined;
  const steps: Step[] = [];
  const billed: CostCall[] = [];
  let body: { content?: Block[]; stop_reason?: string; usage?: Usage } | null = null;
  const said: string[] = []; // Text from every round, kept in case the turn stops before a final reply.
  let retried = false;
  let stopped = "";
  try {
    for (;;) {
      if (opts.spend && spentLastHour(opts.spend.log) >= perms.capPerHour)
        throw new Error(`That hit your spending cap of $${perms.capPerHour} an hour. Raise it in Settings to keep going.`);
      const at = Date.now();
      const res = await post(opts, {
        model: opts.model,
        max_tokens: PROFILE.answerTokens,
        // The system prompt and tools are the same every turn, so they're cached; the packet after them changes.
        system: [{ type: "text", text: system, cache_control: { type: "ephemeral" } }],
        // The retry (tools off) says so too, or the model tends to return nothing again (core's LAST_ROUND_NOTE).
        // No cap on rounds: a turn runs until the model answers, the hourly spending cap stops it, or you stop it.
        messages: tools && retried ? withNote(messages as { role: string; content: unknown }[], LAST_ROUND_NOTE) : messages,
        ...(tools ? { tools: offeredTools(toolDefs(opts.model).filter((d) => !only || only.includes(d.name)), perms, approved) } : {}),
        ...(tools && retried ? { tool_choice: { type: "none" } } : {}),
      });
      body = await res.json().catch(() => null);
      if (!res.ok) throw new Error((body as { error?: { message?: string } } | null)?.error?.message ?? `Anthropic API error ${res.status}`);
      opts.spend?.record({ at: Date.now(), usd: costOf(opts.model, body?.usage) });
      billed.push({ at, ...usageOf(body?.usage) });
      const content = body?.content ?? [];
      // The whole content goes back as it came (thinking, server tool results), so the next call can carry on.
      messages.push({ role: "assistant", content });
      if (textOf(content)) said.push(textOf(content));
      // Server tools (web search and fetch, and the code execution they run) ran on Anthropic's side: their calls and
      // results both come back in this reply.
      for (const b of content) {
        if (b.type === "server_tool_use") report(steps, opts, { tool: b.name, id: b.id, input: b.input ?? {}, label: serverLabel(b) });
        const step = b.tool_use_id && b.type.endsWith("_tool_result") ? steps.find((s) => s.id === b.tool_use_id) : undefined;
        if (step) Object.assign(step, serverResult(b.content)), opts.onStep?.(steps);
      }
      if (body?.stop_reason === "pause_turn") continue;
      const calls = content.filter((b) => b.type === "tool_use");
      if (body?.stop_reason !== "tool_use" || !calls.length) {
        // A reply sometimes ends with no text, most often right after tool results (every turn ends with the packet's
        // prefetched ones): ask once more with tools off and the last-round note, so it has to say something.
        if (tools && !textOf(content) && !retried) {
          messages.pop();
          retried = true;
          continue;
        }
        break;
      }
      const results = [];
      // One at a time, so asks come up in order.
      for (const b of calls) {
        // Shown as soon as it starts, so the count goes up live; the label and output settle when it's done.
        const step: Step = { tool: b.name, id: b.id, input: b.input ?? {}, label: startLabel(b), running: true };
        steps.push(step);
        opts.onStep?.(steps);
        const run = await (only && !only.includes(b.name!) ? Promise.resolve({ output: `${b.name} isn't offered here.`, isError: true, label: startLabel(b) }) : gated(b.name!, b.input ?? {}, perms, approved, opts, toolCtx)).catch((e) => ({ output: String(e?.message ?? e), isError: true, label: startLabel(b) }));
        delete step.running;
        Object.assign(step, { label: run.label, output: run.output }, run.isError ? { isError: true } : {});
        opts.onStep?.(steps);
        results.push({ type: "tool_result", tool_use_id: b.id, content: run.output, ...(run.isError ? { is_error: true } : {}) });
      }
      messages.push({ role: "user", content: results });
    }
  } catch (err) {
    // Once tools have run, the turn is kept with a note of where it stopped, so the next message can pick it back up.
    if (opts.signal?.aborted || !steps.length) throw err;
    stopped = err instanceof Error ? err.message : String(err);
  }
  const final = stopped ? "" : textOf(body?.content ?? []);
  if (final) return { answer: final, steps, calls: billed, finished: true, approved };
  if (!steps.length) throw new Error(`No text in the answer (stop reason: ${body?.stop_reason ?? "unknown"})`);
  const ran = steps.map((s) => s.label ?? s.tool).join("; ");
  const note = `(Stopped before finishing${stopped ? `: ${stopped}` : " without a final reply"}. Tools it ran: ${ran}.)`;
  return { answer: [...said, note].join("\n\n"), steps, calls: billed, finished: false, approved };
}

export interface ModelRun {
  answer: string;
  steps: Step[];
  calls: CostCall[];
  /** False when the turn stopped before a final reply and `answer` says where it got to. */
  finished: boolean;
  /** What the user OK'd during the run (web_search and sites). */
  approved: Set<string>;
}

/** The only tools a revision pass gets: lookups, so a note that came from a page the draft quoted can't run a command or fetch. */
export const REVISION_TOOLS = ["search_history", "recall", "find_code"] as const;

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
  if (!opts.review || !draft.finished) return draft;
  const perms = opts.permissions ?? { ...DEFAULT_PERMISSIONS, capPerHour: Infinity };
  const overCap = () => Boolean(opts.spend && spentLastHour(opts.spend.log) >= perms.capPerHour);
  const step: Step = { tool: "review", id: "beep_review", input: { model: REVIEW_MODEL }, label: "checking the reply", running: true };
  const steps = [...draft.steps, step];
  const calls = [...draft.calls];
  const done = (answer: string, label: string, more: Partial<Step> = {}): ModelRun => {
    delete step.running;
    Object.assign(step, { label, ...more });
    opts.onStep?.(steps);
    return { answer, steps, calls, finished: true, approved: draft.approved };
  };
  if (overCap()) return done(draft.answer, "skipped the reply check: at the spending cap");
  opts.onStep?.(steps);
  let verdict: string;
  try {
    const at = Date.now();
    const res = await post(opts, reviewRequest({ rules: ctx.rules, message: ctx.message, draft: draft.answer }));
    const body: { content?: Block[]; usage?: Usage; error?: { message?: string } } | null = await res.json().catch(() => null);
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
    const revised = await runModel(ctx.system, messages, { ...opts, onStep: (s) => opts.onStep?.([...steps, ...s]) }, ctx.toolCtx, REVISION_TOOLS, draft.approved);
    steps.push(...revised.steps);
    calls.push(...revised.calls);
    if (!revised.finished) return done(draft.answer, "the reply check flagged something; the revision didn't finish, so this is the first reply", { output: verdict });
    return done(revised.answer, "the reply check flagged something, so it was revised", { output: verdict });
  } catch (err) {
    if (opts.signal?.aborted) throw err;
    return done(draft.answer, "the reply check flagged something; the revision failed, so this is the first reply", { output: `${verdict}\n\n${err instanceof Error ? err.message : String(err)}` });
  }
}

const textOf = (content: Block[]) => content.filter((b) => b.type === "text").map((b) => b.text).join("");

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
  const detail = name === "bash" ? String(input.command ?? "") : name === "recall" ? gapList(input.gaps) : String(input.query ?? "");
  if (rule === "ask" && !(await opts.approve?.({ tool: name === "recall" ? "search_history" : name, label: name === "bash" ? "Run this command?" : name === "find_code" ? "Look up code in your files?" : "Search your past chats?", detail })))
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

interface Block {
  type: string;
  text?: string;
  id?: string;
  name?: string;
  input?: Record<string, unknown>;
  tool_use_id?: string;
  content?: unknown;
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
function startLabel(b: Block): string {
  const input = b.input ?? {};
  if (b.name === "bash") return `$ ${String(input.command ?? "").replace(/\s+/g, " ").slice(0, 80)}`;
  if (b.name === "search_history") return `searching past chats for “${input.query ?? ""}”`;
  if (b.name === "recall") return `recalling ${gapList(input.gaps)}`;
  if (b.name === "ask_web_search") return `asking to search the web for “${input.query ?? ""}”`;
  if (b.name === "ask_web_fetch") return `asking to read ${input.url ?? "a page"}`;
  return String(b.name);
}

function serverLabel(b: Block): string {
  const input = b.input ?? {};
  if (b.name === "web_search") return `searched the web for “${input.query ?? ""}”`;
  if (b.name === "web_fetch") return `read ${input.url ?? "a page"}`;
  if (b.name === "bash_code_execution") return `$ ${String(input.command ?? "").replace(/\s+/g, " ").slice(0, 80)} (Anthropic's sandbox)`;
  if (b.name === "code_execution") return `ran code: ${String(input.code ?? "").split("\n")[0]!.slice(0, 70)} (Anthropic's sandbox)`;
  if (b.name === "text_editor_code_execution") return `${input.command ?? "edit"} ${input.path ?? ""} (Anthropic's sandbox)`.replace(/\s+/g, " ");
  return String(b.name);
}
