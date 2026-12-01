// The arms. Each answers one question from the same past chats, seeing them a different way.
// Every arm gets the same system prompt and question. Every arm but plain `compaction` gets the same search
// tool, so `compaction` stays the classic approach and `compaction-search` is the fair comparison.

import type Anthropic from "@anthropic-ai/sdk";
import { LAST_ROUND_NOTE, messagePrompt, recall, RECALL_HINT, RECALL_TOOL as CORE_RECALL_TOOL, searchHistory, withNote, estimateTokens, HISTORY_NOTICE, SEARCH_TOOL as CORE_SEARCH_TOOL, type Profile, type Session } from "@beep/core";
import { embedderFor } from "./embedder.ts";
import type { Question } from "./longmemeval.ts";
import { BilledError, costOf, type ModelClient, type ModelRequest } from "./model.ts";

export type ArmName = "full" | "compaction" | "compaction-search" | "packet" | "packet-block" | "packet-notrust" | "packet-norules" | "bare";
/** The five main arms, run when --arms isn't given. */
export const DEFAULT_ARMS: ArmName[] = ["full", "compaction", "compaction-search", "packet", "bare"];
/** Every arm: the main five plus packet variants that each change one thing. The variants are ablations, not what the app runs. */
export const ARMS: ArmName[] = [...DEFAULT_ARMS, "packet-block", "packet-notrust", "packet-norules"];

/** Output cap per call. Generous, since a cut-off answer is a measurement error; profile.answerTokens only budgets the window. */
export const MAX_OUTPUT = 16_000;

/** Everything model-specific comes from the profile: budgets, windows, tools, search size. */
export interface ArmConfig {
  model: ModelClient;
  reader: string;
  profile: Profile;
  /** Which repeat this is. Real models vary run to run; the subagent backend keys answers by it. */
  seed?: number;
  /**
   * Compaction summaries by question and repeat, so `compaction` and `compaction-search` read the same summary
   * and differ only in the tool. Each arm still reports the summary's cost as its own; the second arm's copy is
   * marked reused, so run totals count it once.
   */
  summaries?: Map<string, Promise<{ context: string; calls: Call[] }>>;
}

export interface Call {
  purpose: ModelRequest["purpose"];
  model: string;
  input: number;
  output: number;
  cost: number;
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
}

export const SYSTEM =
  "You are a helpful assistant in a long-running chat with the user. Use what you know from your past chats with them to answer. If the past chats don't say, say so instead of guessing.";

/** core's definition, the one the web chat offers. */
export const SEARCH_TOOL: Anthropic.Tool = CORE_SEARCH_TOOL;
/** core's recall tool, offered beside search_history as in the web chat. */
export const RECALL_TOOL: Anthropic.Tool = CORE_RECALL_TOOL;
/** The reader's tools whenever it has any. */
export const TOOLS: Anthropic.Tool[] = [SEARCH_TOOL, RECALL_TOOL];

export const SUMMARY_NOTE = (canSearch: boolean, recallHint = false) =>
  `Earlier chat history was summarized to fit, and the summary may leave details out.${canSearch ? ` The search_history tool can reach all of it.${recallHint ? ` ${RECALL_HINT}` : ""}` : ""}`;

const ask = (q: Question) => `Current date: ${q.date}\n\n${q.question}`;

/**
 * The reader's first message for an arm, exactly as sent. Compaction needs the model, so it isn't here. `search` is the
 * arm's search_history for the question, when messagePrompt made one, so a prefetched call and the reader's own agree.
 */
export function firstMessages(
  arm: Exclude<ArmName, "compaction" | "compaction-search">,
  q: Question,
  profile: Profile,
): { messages: Anthropic.MessageParam[]; contextTokens: number; search?: (query: string, limit?: number) => string } {
  switch (arm) {
    case "full": {
      const context = renderChats(q.sessions);
      return { messages: [{ role: "user", content: `Past chats:\n\n${context}\n\n${ask(q)}` }], contextTokens: estimateTokens(context) };
    }
    case "packet": {
      // core's messagePrompt with the profile as is: exactly what the web chat sends, which builds a packet on every
      // message (no switchAt fallback to the whole chat) and makes its lookups real tool calls.
      const { tokens, prompt, search } = messagePrompt({ system: SYSTEM, history: q.sessions, message: q.question, sendAs: ask(q), profile, embed: embedderFor(profile) });
      return { messages: [...prompt.messages, ...prompt.prefetch] as Anthropic.MessageParam[], contextTokens: tokens, search };
    }
    // Ablations: the same packet with one part of its head left out. The builder drops it, so the freed tokens go back to the budget.
    case "packet-notrust":
      return firstMessages("packet", q, { ...profile, trustNote: false });
    case "packet-norules":
      return firstMessages("packet", q, { ...profile, standingRules: false });
    // Ablation, not what the app runs: the lookups inside the <packet> block instead of as tool calls.
    case "packet-block":
      return firstMessages("packet", q, { ...profile, packetAs: "block" });
    case "bare": {
      const notice = HISTORY_NOTICE(q.sessions.map((s) => s.date ?? "").filter(Boolean).sort()[0] ?? "", profile.maxToolRounds > 0, profile.recallHint);
      return { messages: [{ role: "user", content: `${notice}\n\n${ask(q)}` }], contextTokens: estimateTokens(notice) };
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
      return await readerLoop(reader, calls, [{ role: "user", content: `${note}\n\n${context}\n\n${ask(q)}` }], estimateTokens(`${note}\n\n${context}`), q);
    }
    const { messages, contextTokens, search } = firstMessages(arm, q, cfg.profile);
    return await readerLoop(cfg, calls, messages, contextTokens, q, search);
  } catch (err) {
    // Calls made before the failure were still paid for, so they go with the error. A new error each time,
    // since a shared summary's failure reaches two arms.
    const e = err instanceof Error ? err : new Error(String(err));
    throw Object.assign(new Error(e.message), e, { name: e.name, calls });
  }
}

function summarize(q: Question, cfg: ArmConfig): Promise<{ context: string; calls: Call[] }> {
  const key = `${q.id}#${cfg.seed ?? 0}`;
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

async function readerLoop(cfg: ArmConfig, calls: Call[], messages: Anthropic.MessageParam[], contextTokens: number, q: Question, search?: (query: string, limit?: number) => string): Promise<ArmResult> {
  const { maxToolRounds } = cfg.profile;
  let toolCalls = 0;
  let retried = false;
  for (let round = 0; ; round++) {
    // As in the web chat's loop: an empty reply gets one more try with tools off, and a forced last round says so.
    const canSearch = round < maxToolRounds && !retried;
    // Once searches run out the tool stays defined, since earlier turns use it, but the model can only answer.
    // A tool_use already in the messages (a prefetched lookup) needs the tool defined even with no searches left.
    const defined = maxToolRounds > 0 || messages.some((m) => typeof m.content !== "string" && m.content.some((b) => b.type === "tool_use"));
    const tools = defined ? { tools: TOOLS, toolChoice: canSearch ? ("auto" as const) : ("none" as const) } : {};
    const sent = defined && !canSearch ? withNote(messages, LAST_ROUND_NOTE) : messages;
    const res = await call(cfg, calls, { model: cfg.reader, system: SYSTEM, messages: sent, maxTokens: MAX_OUTPUT, purpose: "reader", ...tools });
    if (!res.text.trim() && !res.toolCalls.length && defined && !retried) {
      retried = true;
      continue;
    }
    if (!res.toolCalls.length || !canSearch) return { answer: res.text, calls, contextTokens, toolCalls };
    toolCalls += res.toolCalls.length;
    // The same search function serves search_history and each of recall's gaps, as in the web chat.
    const find = search ?? ((query: string, limit = cfg.profile.searchResults) => searchHistory(q.sessions, query, { ...cfg.profile, searchResults: limit }, embedderFor(cfg.profile)));
    messages = [
      ...messages,
      { role: "assistant", content: res.content },
      {
        role: "user",
        content: res.toolCalls.map((tc) => ({
          type: "tool_result" as const,
          tool_use_id: tc.id,
          content: tc.name === RECALL_TOOL.name ? recall(find, tc.input.gaps, cfg.profile.searchResults) : find(String(tc.input.query ?? "")),
        })),
      },
    ];
  }
}

async function call(cfg: ArmConfig, calls: Call[], req: ModelRequest) {
  const record = (usage: { input: number; output: number }, latencyMs: number) =>
    calls.push({ purpose: req.purpose, model: req.model, ...usage, cost: costOf(req.model, usage), latencyMs });
  try {
    const res = await cfg.model.complete({ ...req, seed: cfg.seed });
    record(res.usage, res.latencyMs);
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
  for (const chat of renderEach(sessions)) {
    if (pending && estimateTokens(summary + pending + chat) > compactAt) await fold();
    pending += chat + "\n\n";
  }
  // A last chat bigger than the budget on its own still gets folded, so the context stays within compactAt.
  if (estimateTokens(summary + pending) > compactAt) await fold();
  return `${summary ? `Summary of earlier chats:\n${summary}\n\n` : ""}Recent chats:\n\n${pending.trim()}`;
}


const renderEach = (sessions: Session[]) =>
  sessions.map((s) => `### Chat on ${s.date ?? "an unknown date"}\n${s.turns.map((t) => `${t.role}: ${t.content}`).join("\n")}`);
const renderChats = (sessions: Session[]) => renderEach(sessions).join("\n\n");
