// Assembles what the model is sent, in the fixed order that keeps the cached prefix stable:
// system prompt and tools, then the packet, then the recent turns, then the new message.

import type { Turn } from "./chat.ts";
import { buildPacket, searchHistory, type BuildPacketInput, type Packet, type SearchSkip } from "./packet.ts";
import type { Profile } from "./profiles.ts";
import { lookupSymbols, type SymbolIndex, type SymbolItem, type SymbolLookup } from "./symbols.ts";
import { estimateTokens } from "./text.ts";
import { RECENT_CALLS_ID, RECENT_CALLS_TOOL, recentCallsText, type CallGist } from "./turn.ts";

export interface PromptParts {
  system: string;
  packet: string;
  recentTurns: Turn[];
  message: string;
}

/** A Messages API content block, as far as the prompt needs one. */
export type PromptBlock =
  | { type: "text"; text: string }
  | { type: "tool_use"; id: string; name: string; input: Record<string, unknown> }
  | { type: "tool_result"; tool_use_id: string; content: string };

export interface PromptMessage {
  role: "user" | "assistant";
  content: string | PromptBlock[];
}

export interface AssembledPrompt {
  system: string;
  /** Ends with the message, so a caller can attach files to it or slot turns in ahead of it. */
  messages: Turn[];
  /** Tool calls already made for the message (profile.packetAs "tools"), to send after `messages`. Empty otherwise. */
  prefetch: PromptMessage[];
}

export function assemblePrompt({ system, packet, recentTurns, message }: PromptParts): AssembledPrompt {
  // Back-to-back turns from the same role are fine: the API joins them into one.
  return {
    system,
    messages: [{ role: "user", content: `<packet>\n${packet}\n</packet>` }, ...recentTurns, { role: "user", content: message }],
    prefetch: [],
  };
}

/** A packet that found nothing older is only its one-line notice. */
export const packetEmpty = (text: string) => !text.includes("\n");

/** The search tool's definition, the same in every entry point; searchHistory runs it. */
export const SEARCH_TOOL = {
  name: "search_history",
  description: "Search all past chats with the user. Returns the best-matching passages with their dates.",
  input_schema: { type: "object" as const, properties: { query: { type: "string", description: "What to look for" } }, required: ["query"] },
};

export interface MessagePromptInput extends BuildPacketInput {
  system: string;
  /** The text the model gets for the message, when it isn't the message itself (the evals add the question's date). */
  sendAs?: string;
  /** A note added to the end of the packet, like the web chat's list of open side threads. */
  note?: string;
  /**
   * The previous reply's tool calls as gists (core's runTurn log). With packetAs "tools" they come in as a recent_calls
   * call the model appears to have made, so "continue" picks up instead of running everything again.
   */
  lastCalls?: CallGist[];
}

/** The output cap on a reply to the user: the profile's answerTokens. The web chat and the eval reader both use it. */
export const replyTokens = (profile: Pick<Profile, "answerTokens">) => profile.answerTokens;

/**
 * Said on a forced last round (tools off): after the round cap, or when a reply came back empty. It asks for the
 * answer, not a status report: LFM3 1.7B read the old "what you did, where it stands, and what's left" literally and
 * wrote reports that hedged instead of answering. A turn stopped mid-work (runTurn's cap on fresh contexts) writes its
 * own where-it-stands note instead.
 */
export const LAST_ROUND_NOTE =
  "No more tool calls this turn. Answer the user's message now in plain text, from what you found: lead with the answer. If it isn't in what you found, say so plainly. Only if the work was cut off partway, add one short line at the end on what's left.";

/** The messages with a note added to the end of the last user message (or as one), for that one request only. */
export function withNote<T extends { role: string; content: unknown }>(messages: T[], note: string): T[] {
  const last = messages.at(-1);
  if (last?.role !== "user") return [...messages, { role: "user", content: note } as unknown as T];
  const blocks = typeof last.content === "string" ? [{ type: "text", text: last.content }] : (last.content as unknown[]);
  return [...messages.slice(0, -1), { ...last, content: [...blocks, { type: "text", text: note }] }];
}

export const PREFETCH_ID = "toolu_beep_prefetch";
export const CODE_PREFETCH_ID = "toolu_beep_prefetch_code";
export const PREFETCH_NOTE =
  "Beep already ran tool calls for this message; they come right after it. Each result is exactly what that tool returns for that query, and it may not be what's needed: if a query looks off, run the tool again with a better one.";

/** The code lookup tool's definition, the same in every entry point; findCode runs it. */
export const CODE_TOOL = {
  name: "find_code",
  description:
    "Find where the functions, classes, types and constants named in the query are defined in the user's files. One definition comes back as path:line with its signature; two or three as a list of places; more than that, or none, as nothing.",
  input_schema: { type: "object" as const, properties: { query: { type: "string", description: "Text naming the identifiers, like `buildPacket` or the user's message" } }, required: ["query"] },
};
export const NO_CODE = "No definitions found.";

/** The find_code tool: core's symbol lookup at the shape and budget the packet's Code section used. */
export function findCode(index: SymbolIndex, query: string, profile: Profile): SymbolLookup {
  return lookupSymbols(query, index, { blockTokens: 0, packetTokens: profile.packetTokens, shape: "signature" });
}

export interface MessagePromptResult {
  packet: Packet;
  /** Everything the model was handed in place of the history, as text ("" for nothing), for showing and saving. */
  sent: string;
  /** Estimated tokens of `sent` as the model gets it. */
  tokens: number;
  /** The <packet> block's text alone ("" when none was sent); `sent` also has the prefetched calls flattened in. */
  block: string;
  /** The tool calls made for the model before it saw the message (packetAs "tools"), exactly as sent: name, input, result. */
  prefetched: { id: string; name: string; input: { query?: string }; result: string }[];
  prompt: AssembledPrompt;
  /**
   * The search_history tool for this turn. The prefetched call came from it, so the model running the same query again
   * gets the same text. It leaves out the turns that ride along raw, since the model already has them word for word.
   */
  search: (query: string) => string;
  /** The find_code tool for this turn, when there's a code index. */
  code?: (query: string) => string;
  /** Definitions the model was handed, in the block or through find_code. */
  codeItems: SymbolItem[];
}

/**
 * One message's prompt, the same code for every entry point: build the packet, leave it out when it found nothing
 * older, then the recent turns and the message. With profile.packetAs "tools", the packet's lookups are real tool
 * calls in `prompt.prefetch` (search_history, and find_code when the message names code) instead of sections of the block.
 */
export function messagePrompt({ system, sendAs, note, lastCalls, ...input }: MessagePromptInput): MessagePromptResult {
  const tools = input.profile.packetAs === "tools" && input.profile.maxToolRounds > 0;
  // In tools mode the code lookup is its own call, so the block gets no Code section.
  const packet = buildPacket(tools ? { ...input, code: undefined } : input);
  const current = input.history.find((s) => s.id === input.currentSessionId);
  const skip: SearchSkip | undefined = current && { sessionId: current.id, from: current.turns.length - packet.recentTurns.length };
  const search = (query: string) => searchHistory(input.history, query, input.profile, input.embed, skip);
  const index = input.code;
  const code = index && ((query: string) => findCode(index, query, input.profile).text || NO_CODE);
  const message = sendAs ?? input.message;

  if (!tools) {
    const sent = [packetEmpty(packet.text) ? "" : packet.text, note ?? ""].filter(Boolean).join("\n\n");
    const prompt = assemblePrompt({ system, packet: sent, recentTurns: packet.recentTurns, message });
    if (!sent) prompt.messages.shift();
    // The last reply's calls are a call even here: blocking the lookup tools doesn't block them.
    const recent = lastCalls?.length ? recentCallsText(lastCalls, input.profile) : "";
    if (recent)
      prompt.prefetch = [
        { role: "assistant", content: [{ type: "tool_use", id: RECENT_CALLS_ID, name: RECENT_CALLS_TOOL.name, input: {} }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: RECENT_CALLS_ID, content: recent }] },
      ];
    const prefetched = recent ? [{ id: RECENT_CALLS_ID, name: RECENT_CALLS_TOOL.name, input: {}, result: recent }] : [];
    const all = [sent, recent && `${RECENT_CALLS_TOOL.name} returned:\n${recent}`].filter(Boolean).join("\n\n");
    return { packet, sent: all, tokens: sent ? packet.tokens + (recent ? estimateTokens(recent) : 0) : recent ? estimateTokens(recent) : 0, block: sent, prefetched, prompt, search, code, codeItems: packet.code };
  }

  const calls: { id: string; name: string; query?: string; result: string }[] = [];
  // The last reply's calls first: they're what this message most often follows on from.
  if (lastCalls?.length) calls.push({ id: RECENT_CALLS_ID, name: RECENT_CALLS_TOOL.name, result: recentCallsText(lastCalls, input.profile) });
  // Search runs whenever the packet would have searched and there's older history to search: an empty result is the
  // tool's own "No matches.", which tells the model as much as the block's not-found line did.
  const older = (skip?.from ?? 0) > 0 || input.history.some((s) => s.id !== current?.id && s.turns.length);
  if (packet.retrieved && older) calls.push({ id: PREFETCH_ID, name: SEARCH_TOOL.name, query: packet.resolution.query, result: search(packet.resolution.query) });
  // Code, like the block's Code section, sits behind no history bar, and only comes along when the message names something defined.
  const lookup = index ? findCode(index, input.message, input.profile) : undefined;
  if (lookup?.items.length) calls.push({ id: CODE_PREFETCH_ID, name: CODE_TOOL.name, query: input.message, result: lookup.text });

  const head = calls.length ? `${packet.head}\n\n${PREFETCH_NOTE}` : packetEmpty(packet.head) ? "" : packet.head;
  const block = [head, note ?? ""].filter(Boolean).join("\n\n");
  const prompt = assemblePrompt({ system, packet: block, recentTurns: packet.recentTurns, message });
  if (!block) prompt.messages.shift();
  if (calls.length)
    prompt.prefetch = [
      { role: "assistant", content: calls.map((c) => ({ type: "tool_use" as const, id: c.id, name: c.name, input: c.query === undefined ? {} : { query: c.query } })) },
      { role: "user", content: calls.map((c) => ({ type: "tool_result" as const, tool_use_id: c.id, content: c.result })) },
    ];
  const sent = [block, ...calls.map((c) => `${c.name}${c.query === undefined ? "" : ` "${c.query}"`} returned:\n${c.result}`)].filter(Boolean).join("\n\n");
  const prefetched = calls.map((c) => ({ id: c.id, name: c.name, input: c.query === undefined ? {} : { query: c.query }, result: c.result }));
  return { packet, sent, tokens: estimateTokens(sent), block, prefetched, prompt, search, code, codeItems: lookup?.items ?? [] };
}
