// The arms. Each answers one question from the same past chats, seeing them a different way.
// Every arm gets the web chat's system prompt and the question. Every arm but plain `compaction` gets the web chat's
// tools (core's lookups among them), so `compaction` stays the classic approach and `compaction-search` is the fair comparison.

import type Anthropic from "@anthropic-ai/sdk";
import { liveLookBack, lookBackNotes, lookBackRequest, lookBackStretches, messagePrompt, NO_WEB_NOTE, SESSION_GAP, sessionsToLookBack, type Note, RECALL_HINT, runTurn, sessionTime, splitTopics, systemPrompt, topicSystem, turnLookups, estimateTokens, HISTORY_NOTICE, type Msg, type Profile, type Provider, type ReplyBlock, type Session, type Stretch, type ToolDef, type TurnLookups } from "@beep/core";
import { embedderFor } from "./embedder.ts";
import type { Question } from "./longmemeval.ts";
import { BilledError, costOf, type ModelClient, type ModelRequest, type ModelResponse } from "./model.ts";
import { emptyDisk, READER_TOOLS, runReaderTool } from "./tools.ts";

export type ArmName = "full" | "compaction" | "compaction-search" | "packet" | "packet-tools" | "packet-notrust" | "packet-norules" | "packet-noabout" | "packet-notools" | "bare";
/** The five main arms, run when --arms isn't given. */
export const DEFAULT_ARMS: ArmName[] = ["full", "compaction", "compaction-search", "packet", "bare"];
/** Every arm: the main five plus packet variants that each change one thing. The variants are ablations, not what the app runs. */
export const ARMS: ArmName[] = [...DEFAULT_ARMS, "packet-tools", "packet-notrust", "packet-norules", "packet-noabout", "packet-notools"];

/** Output cap for the summarizer and the judge, generous since a cut-off there is a measurement error. The reader gets the app's cap (core's replyTokens). */
export const MAX_OUTPUT = 16_000;

/** Everything model-specific comes from the profile: budgets, windows, tools, search size. */
export interface ArmConfig {
  model: ModelClient;
  reader: string;
  /**
   * The reader as a core provider, called the way the web chat calls one (runModel): LFM3 on a local server through
   * core's localProvider (`--backend local`). Left out, the reader is `model`. The summarizer and judge are always `model`.
   */
  provider?: Provider;
  profile: Profile;
  /** Which repeat this is. Real models vary run to run; the subagent backend keys answers by it. */
  seed?: number;
  /**
   * Compaction summaries by history and repeat, so `compaction` and `compaction-search` read the same summary and
   * differ only in the tool, and real-chat questions asked at one point of a chat share one, as the chat would. Each
   * arm still reports the summary's cost as its own; later copies are marked reused, so run totals count it once.
   */
  summaries?: Map<string, Promise<{ context: string; calls: Call[] }>>;
  /** The look-back's notes by history and repeat, shared the same way as `summaries`. */
  lookBacks?: Map<string, Promise<{ notes: Note[]; calls: Call[] }>>;
}

export interface Call {
  purpose: ModelRequest["purpose"];
  model: string;
  input: number;
  output: number;
  /** Cache tokens, when the backend reports them (claude-cli). `input` is then the uncached part. */
  cacheRead?: number;
  cacheWrite?: number;
  cacheWrite1h?: number;
  cost: number;
  /** The backend's own cost estimate (Claude Code's total_cost_usd), beside the list price in `cost`. */
  reportedCost?: number;
  /** A shared compaction summary another arm already paid for: in this arm's own cost, not again in the run's total. */
  reused?: boolean;
  latencyMs: number;
}

export interface ArmResult {
  answer: string;
  calls: Call[];
  /** Tokens of context the reader saw on its first call: the history, summary or packet. */
  contextTokens: number;
  toolCalls: number;
  /** Fresh contexts the reader's turn started for room (core's runTurn). */
  chains?: number;
  /** The reader's own search queries, in order (not the packet's prefetched one). */
  queries?: string[];
}

/**
 * The reader's system prompt: core's systemPrompt, as the web chat builds it, for the tools the request offers (none
 * says nothing about tools) and the question's date where the web chat puts today's, with the topics note when the
 * profile names topics (messagePrompt adds it the same way in the app).
 */
export const readerSystem = (q: Question, tools: readonly { name: string }[], profile: Profile, notes: string[] = []) =>
  topicSystem(systemPrompt({ tools, today: today(q), notes }), profile);

export const SUMMARY_NOTE = (canSearch: boolean, recallHint = false) =>
  `Earlier chat history was summarized to fit, and the summary may leave details out.${canSearch ? ` The search_history tool can reach all of it.${recallHint ? ` ${RECALL_HINT}` : ""}` : ""}`;

/** The question's day ("2023/05/30 (Tue)", its time dropped), as the web chat names today (#30). */
export const today = (q: Question) => q.date.replace(/ \d{1,2}:\d{2}$/, "");
/** When the question is asked, for the app's current-session rule: `asked`, else its date ("2023/05/30 (Tue) 23:40") read as UTC. */
export const askedAt = (q: Pick<Question, "date" | "asked">) => {
  if (q.asked) return new Date(q.asked);
  const m = q.date.match(/^(\d{4})\/(\d{2})\/(\d{2})\D+(\d{2}):(\d{2})/);
  return m ? new Date(Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!, +m[4]!, +m[5]!)) : undefined;
};

/**
 * The reader's first message for an arm, exactly as sent. Compaction needs the model, so it isn't here. `lookups` are the
 * arm's lookup tools for the question, when messagePrompt made them, so a prefetched call and the reader's own agree.
 */
export function firstMessages(
  arm: Exclude<ArmName, "compaction" | "compaction-search">,
  q: Question,
  profile: Profile,
  fullTokens = FULL_TOKENS,
  notes?: Note[],
): { messages: Anthropic.MessageParam[]; contextTokens: number; lookups?: TurnLookups; search?: (query: string) => string; prefetch?: number; cachePrefix?: string } {
  switch (arm) {
    case "full": {
      const { context, cut } = fitFull(q.sessions, fullTokens);
      const head = cut ? "Past chats (the oldest were left out to fit the context window):" : "Past chats:";
      return { messages: [{ role: "user", content: `${head}\n\n${context}\n\n${q.question}` }], contextTokens: estimateTokens(context), cachePrefix: `${head}\n\n${context}` };
    }
    case "packet": {
      // core's messagePrompt with the profile as is: exactly what the web chat sends, which builds a packet on every
      // message (no switchAt fallback to the whole chat) with its lookups inside the <packet> block.
      // The system prompt is set per request in the reader loop, from the tools that request offers.
      // The topic list is judged at the question's date, as the app judges it at the time of the message. The welcome
      // back runs as in the app, timing the gap from the newest session's date (the app passes its last message's time).
      // A real chat's question (#30) is asked in its own session, so that session's latest turns go word for word.
      // `now` runs the app's current-session rule; LongMemEval's turns carry no times, so no chat is current and each
      // question opens a new one.
      const lookups = messagePrompt({ system: "", history: q.sessions, message: q.question, profile, currentSessionId: q.current, now: askedAt(q), embed: embedderFor(profile), notes, topics: { now: sessionTime({ id: q.date }), welcome: {} } });
      const { tokens, prompt } = lookups;
      // `prefetch`: how many of the messages at the end are the prefetched calls, which runTurn gets apart, as in the app,
      // so a fresh context can leave them out when they don't fit.
      return { messages: [...prompt.messages, ...prompt.prefetch] as Anthropic.MessageParam[], contextTokens: tokens, lookups, search: lookups.search, prefetch: prompt.prefetch.length };
    }
    // Ablations: the same packet with one part of its head left out. The builder drops it, so the freed tokens go back to the budget.
    case "packet-notrust":
      return firstMessages("packet", q, { ...profile, trustNote: false }, fullTokens, notes);
    case "packet-norules":
      return firstMessages("packet", q, { ...profile, standingRules: false }, fullTokens, notes);
    case "packet-noabout":
      return firstMessages("packet", q, { ...profile, about: undefined }, fullTokens, notes);
    // The packet alone, no tool calls at all: the reader answers from what it was handed.
    case "packet-notools":
      return firstMessages("packet", q, { ...profile, maxToolRounds: 0 }, fullTokens, notes);
    // Ablation, not what the app runs: the packet's lookups as real tool calls after the message instead of in the block.
    case "packet-tools":
      return firstMessages("packet", q, { ...profile, packetAs: "tools" }, fullTokens, notes);
    case "bare": {
      const notice = HISTORY_NOTICE(q.sessions.map((s) => s.date ?? "").filter(Boolean).sort()[0] ?? "", profile.maxToolRounds > 0, profile.recallHint);
      return { messages: [{ role: "user", content: `${notice}\n\n${q.question}` }], contextTokens: estimateTokens(notice) };
    }
  }
}

export async function runArm(arm: ArmName, q: Question, cfg: ArmConfig): Promise<ArmResult> {
  const calls: Call[] = [];
  try {
    if (arm === "compaction" || arm === "compaction-search") {
      const { context, calls: paid } = await summarize(q, cfg).catch((err) => {
        calls.push(...((err as { calls?: Call[] }).calls ?? []));
        throw err;
      });
      calls.push(...paid);
      const reader = arm === "compaction" ? { ...cfg, profile: { ...cfg.profile, maxToolRounds: 0 } } : cfg;
      // Told what the packet and bare arms are told: history was cut, and the tool (when there is one) reaches all of it.
      const note = SUMMARY_NOTE(reader.profile.maxToolRounds > 0, reader.profile.recallHint);
      return await readerLoop(reader, calls, [{ role: "user", content: `${note}\n\n${context}\n\n${q.question}` }], estimateTokens(`${note}\n\n${context}`), q, undefined, false);
    }
    if (arm === "packet-notools") cfg = { ...cfg, profile: { ...cfg.profile, maxToolRounds: 0 } };
    // The packet arms get the look-back's notes, as the web chat's packet does (not on a local reader: the app runs it only on Claude).
    let notes: Note[] | undefined;
    if (arm.startsWith("packet") && !cfg.provider) {
      const made = await lookBack(q, cfg);
      calls.push(...made.calls);
      notes = made.notes;
    }
    const { messages, contextTokens, lookups, prefetch, cachePrefix } = firstMessages(arm, q, cfg.profile, fullTokensFor(cfg.reader), notes);
    // `full` is the goal post with the whole history, so it isn't held to the profile's window.
    return await readerLoop(cfg, calls, messages, contextTokens, q, lookups, arm !== "full", prefetch, cachePrefix);
  } catch (err) {
    // Calls made before the failure were still paid for, so they go with the error. A new error each time,
    // since a shared summary's failure reaches two arms.
    const e = err instanceof Error ? err : new Error(String(err));
    throw Object.assign(new Error(e.message), e, { name: e.name, calls });
  }
}

/**
 * The look-back (core's lookback.ts) over the question's history, as the web chat runs it: the live pass after each reply
 * of a session with times, then the full pass once the session has gone quiet by the time the question is asked, oldest
 * first, each told the notes saved so far. Questions on the same
 * history share it, like the compaction summaries; later copies count it as reused.
 */
export function lookBack(q: Question, cfg: ArmConfig): Promise<{ notes: Note[]; calls: Call[] }> {
  const key = `${q.historyKey ?? q.id}#${cfg.seed ?? 0}`;
  const cached = cfg.lookBacks?.get(key);
  if (cached) return cached.then((made) => ({ ...made, calls: made.calls.map((c) => ({ ...c, reused: true })) }));
  const own: Call[] = [];
  const made = (async () => {
    const notes: Note[] = [];
    const read = async (s: Session, r: Stretch, gist: boolean) => {
      const body = lookBackRequest(s, notes, r, gist);
      const res = await call(cfg, own, { model: body.model, system: body.system, messages: body.messages, tools: body.tools as Anthropic.Tool[], maxTokens: body.max_tokens, purpose: "look-back" });
      notes.push(...lookBackNotes(res.toolCalls.map((c) => ({ type: "tool_use", name: c.name, input: c.input })), s, notes, r));
    };
    const quiet = new Set(sessionsToLookBack(q.sessions, () => false, askedAt(q) ?? new Date(), SESSION_GAP));
    for (const s of q.sessions) {
      // The live pass, as the web chat runs it after each reply while a session is going: replayed reply by reply, each
      // as of that reply's time. Sessions without times (imported, benchmark) are never live, in the app or here.
      let readTo = 0;
      for (const [i, t] of s.turns.entries()) {
        if (t.role !== "assistant" || !t.at) continue;
        const live = liveLookBack([{ ...s, turns: s.turns.slice(0, i + 1) }], () => readTo, new Date(t.at), SESSION_GAP);
        if (live) await read(s, live.stretch, false), (readTo = i + 1);
      }
      // Then the full look-back, once the session has gone quiet by the time the question is asked.
      if (quiet.has(s)) for (const r of lookBackStretches(s)) await read(s, r, true);
    }
    return { notes, calls: own };
  })();
  cfg.lookBacks?.set(key, made);
  return made;
}

function summarize(q: Question, cfg: ArmConfig): Promise<{ context: string; calls: Call[] }> {
  const key = `${q.historyKey ?? q.id}#${cfg.seed ?? 0}`;
  const cached = cfg.summaries?.get(key);
  if (cached) {
    const reuse = (calls: Call[]) => calls.map((c) => ({ ...c, reused: true }));
    return cached.then(
      (made) => ({ ...made, calls: reuse(made.calls) }),
      (err) => {
        const e = err instanceof Error ? err : new Error(String(err));
        throw Object.assign(new Error(e.message), e, { name: e.name, calls: reuse((err as { calls?: Call[] }).calls ?? []) });
      },
    );
  }
  const own: Call[] = [];
  const made = compact(q.sessions, cfg, own).then(
    (context) => ({ context, calls: own }),
    (err) => {
      throw Object.assign(err instanceof Error ? err : new Error(String(err)), { calls: own });
    },
  );
  cfg.summaries?.set(key, made);
  return made;
}

/**
 * The reader: core's runTurn, the loop the web chat runs, with the web chat's tools (#47) and the profile's rounds.
 * `windowed` holds it to the profile's window, so a round that won't fit carries on in a fresh context as in the app;
 * the `full` and compaction arms aren't, since what they measure is a reader that has the whole history or the summary.
 */
async function readerLoop(cfg: ArmConfig, calls: Call[], messages: Anthropic.MessageParam[], contextTokens: number, q: Question, lookups?: TurnLookups, windowed = true, prefetch = 0, cachePrefix?: string): Promise<ArmResult> {
  const { maxToolRounds } = cfg.profile;
  // Once searches run out the tools stay defined, since earlier turns use them, but the model can only answer.
  // A tool_use already in the messages (a prefetched lookup) needs the tool defined even with no searches left.
  const defined = maxToolRounds > 0 || messages.some((m) => typeof m.content !== "string" && m.content.some((b) => b.type === "tool_use"));
  // Arms without a packet get the same lookups for the question, with no current chat (core's turnLookups), made on first use.
  const found = () => (lookups ??= turnLookups({ history: q.sessions, message: q.question, profile: cfg.profile, embed: embedderFor(cfg.profile) }));
  // The question's own shell disk, made on its first bash call.
  let disk: ReturnType<typeof emptyDisk> | undefined;
  const queries: string[] = [];
  const provider = cfg.provider;
  // On a provider without Anthropic's server tools (the local LFM3 reader), the web chat offers no web tools and says
  // so (#27); the reader does the same.
  const web = !provider || provider.serverTools;
  const tools = web ? READER_TOOLS : READER_TOOLS.filter((t) => t.name !== "web_search" && t.name !== "web_fetch");
  const out = await runTurn({
    profile: windowed ? cfg.profile : { ...cfg.profile, contextWindow: Infinity },
    system: readerSystem(q, defined ? tools : [], cfg.profile, web || !defined ? [] : [NO_WEB_NOTE]),
    messages: messages.slice(0, messages.length - prefetch) as Msg[],
    prefetch: messages.slice(messages.length - prefetch) as Msg[],
    request: q.question,
    tools: () => (defined ? (tools as unknown as ToolDef[]) : []),
    maxRounds: maxToolRounds,
    // As the web chat's runModel passes them: the provider's own count and call.
    ...(provider?.count ? { count: (req) => provider.count!({ model: cfg.reader, ...req }) } : {}),
    async call(req) {
      if (provider) {
        const started = Date.now();
        const reply = await provider.call({ model: cfg.reader, system: req.system, maxTokens: req.maxTokens, messages: req.messages, ...(req.tools ? { tools: req.tools } : {}), ...(req.toolChoice ? { toolChoice: req.toolChoice } : {}) });
        const usage = { input: Number(reply.usage?.input_tokens ?? 0), output: Number(reply.usage?.output_tokens ?? 0) };
        // A local model costs nothing; a reply cut off at the answer cap is an error, as on the API.
        calls.push({ purpose: "reader", model: cfg.reader, ...usage, cost: provider.metered ? costOf(cfg.reader, usage) : 0, latencyMs: Date.now() - started });
        if (reply.stop_reason === "max_tokens") throw new BilledError(`${cfg.reader} ran out of output tokens (${req.maxTokens}) before answering`, usage, Date.now() - started);
        return reply;
      }
      const res = await call(cfg, calls, {
        model: cfg.reader,
        system: req.system,
        // A copy: the loop keeps adding to its own list, and the client (or a test's stand-in) may hold on to this one.
        messages: [...req.messages] as Anthropic.MessageParam[],
        // core's replyTokens, the app's answer cap.
        maxTokens: req.maxTokens,
        purpose: "reader",
        ...(cachePrefix ? { cachePrefix } : {}),
        ...(req.tools ? { tools: req.tools as unknown as Anthropic.Tool[], toolChoice: req.toolChoice ?? ("auto" as const) } : {}),
      });
      return { content: res.content as ReplyBlock[], stop_reason: res.toolCalls.length ? "tool_use" : "end_turn" };
    },
    runTool: (c) => {
      // The reader's own search queries (#30), not the packet's prefetched one.
      if (c.name === "search_history") queries.push(String(c.input.query ?? ""));
      return runReaderTool(c.name, c.input, { lookups: found, disk: () => (disk ??= emptyDisk()), profile: cfg.profile });
    },
  });
  // The hidden topics line (when the profile names topics) comes off the answer before it's judged, with the app's own splitTopics.
  return { answer: splitTopics(out.answer).reply.trim(), calls, contextTokens, toolCalls: out.toolCalls, chains: out.chains, queries };
}

async function call(cfg: ArmConfig, calls: Call[], req: ModelRequest) {
  const record = (usage: ModelResponse["usage"], latencyMs: number, cost = costOf(req.model, usage), reportedCost?: number) =>
    calls.push({ purpose: req.purpose, model: req.model, ...usage, cost, ...(reportedCost !== undefined ? { reportedCost } : {}), latencyMs });
  try {
    const res = await cfg.model.complete({ ...req, seed: cfg.seed });
    record(res.usage, res.latencyMs, res.cost, res.reportedCost);
    return res;
  } catch (err) {
    // A cut-off or refused answer is still billed.
    if (err instanceof BilledError) record(err.usage, err.latencyMs);
    throw err;
  }
}

/** The classic approach: keep the transcript, and fold it into a summary whenever it gets too long. */
async function compact(sessions: Session[], cfg: ArmConfig, calls: Call[]): Promise<string> {
  const { compactAt } = cfg.profile;
  // About a third of the budget in tokens, so the summary leaves room for recent chats and stays well under the
  // output cap (7,500 words is about 10K tokens on claude). Asked for, not forced: the context column shows what each arm got.
  const words = Math.round(compactAt * 0.25);
  let summary = "";
  let pending = "";
  const fold = async () => {
    const res = await call(cfg, calls, {
      model: cfg.reader,
      system: "You keep a running summary of a long chat between a user and an assistant, so the assistant can keep helping later without the full transcript.",
      messages: [
        {
          role: "user",
          content: `${summary ? `Summary so far:\n${summary}\n\n` : ""}New chats:\n\n${pending}\n\nWrite the updated summary in at most ${words} words. Keep facts about the user, what they asked for, decisions, preferences, names, numbers and dates, and what the assistant recommended, listed or answered. Drop small talk.`,
        },
      ],
      maxTokens: MAX_OUTPUT,
      purpose: "summarizer",
    });
    summary = res.text;
    pending = "";
  };
  for (const chat of renderEach(sessions).flatMap(foldParts)) {
    if (pending && estimateTokens(summary + pending + chat) > compactAt) await fold();
    pending += chat + "\n\n";
  }
  // A last chat bigger than the budget on its own still gets folded, so the context stays within compactAt.
  if (estimateTokens(summary + pending) > compactAt) await fold();
  return `${summary ? `Summary of earlier chats:\n${summary}\n\n` : ""}Recent chats:\n\n${pending.trim()}`;
}


/**
 * Most a full-history reader is sent, in estimated tokens (3.5 characters each): a 200K window less the answer's
 * room, the prompt, and headroom for text that tokenizes denser than the estimate (code, other languages). No
 * LongMemEval_S history comes near it (the largest is about 149K); a real chat that passed the window does, and then
 * the oldest turns drop, as a chat app with no compaction would cut them. A prompt that still runs past the window
 * comes back as an API error counted as an outage, not a wrong answer (model.ts isOutage).
 */
export const FULL_TOKENS = 160_000;
/** The same headroom on a 1M window, for readers that have one (Opus 5.5), so the full arm holds BEAM-500K whole. */
export const FULL_TOKENS_1M = 800_000;
const WINDOW_1M = new Set(["claude-opus-5-5"]);
export const fullTokensFor = (reader: string) => (WINDOW_1M.has(reader) ? FULL_TOKENS_1M : FULL_TOKENS);

function fitFull(sessions: Session[], fullTokens = FULL_TOKENS): { context: string; cut: boolean } {
  // Newest turns first, until the next one wouldn't fit; a history that fits renders exactly as before.
  let room = fullTokens;
  let cut = false;
  const kept: Session[] = [];
  for (let i = sessions.length - 1; i >= 0 && !cut; i--) {
    const s = sessions[i]!;
    const turns: Session["turns"] = [];
    room -= estimateTokens(`### Chat on ${s.date ?? "an unknown date"}\n`);
    for (let j = s.turns.length - 1; j >= 0; j--) {
      const cost = estimateTokens(`${s.turns[j]!.role}: ${s.turns[j]!.content}\n`);
      if (cost > room) {
        cut = true;
        break;
      }
      room -= cost;
      turns.unshift(s.turns[j]!);
    }
    if (turns.length) kept.unshift({ ...s, turns });
  }
  return { context: renderChats(kept), cut };
}

/**
 * Most new chat one summary call reads, in estimated tokens. A chat bigger than this (a long real day; no LongMemEval_S
 * chat is over 23K) is folded in parts split between turns, so no call runs past the model's window.
 */
export const FOLD_TOKENS = 100_000;

function foldParts(chat: string): string[] {
  if (estimateTokens(chat) <= FOLD_TOKENS) return [chat];
  // Each later part keeps the chat's date line, so the summary still knows when it was said.
  const [header, ...turns] = chat.split(/\n(?=user: |assistant: )/);
  const parts: string[] = [];
  let part = header!;
  let empty = true;
  for (const turn of turns) {
    if (!empty && estimateTokens(`${part}\n${turn}`) > FOLD_TOKENS) parts.push(part), (part = `${header} (continued)`);
    part = `${part}\n${turn}`;
    empty = false;
  }
  return [...parts, part];
}

const renderEach = (sessions: Session[]) =>
  sessions.map((s) => `### Chat on ${s.date ?? "an unknown date"}\n${s.turns.map((t) => `${t.role}: ${t.content}`).join("\n")}`);
const renderChats = (sessions: Session[]) => renderEach(sessions).join("\n\n");
