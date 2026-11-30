// Assembles what the model is sent, in the fixed order that keeps the cached prefix stable:
// system prompt and tools, then the packet, then the recent turns, then the new message.

import type { Turn } from "./chat.ts";
import { buildPacket, searchHistory, type BuildPacketInput, type Packet, type SearchSkip } from "./packet.ts";
import { estimateTokens } from "./text.ts";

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
}

export const PREFETCH_ID = "toolu_beep_prefetch";
export const PREFETCH_NOTE =
  "Beep already ran a search_history call for this message; it comes right after it. Its result is exactly what the tool returns for that query, and it may not be what's needed: if the query looks off, search again with a better one.";

export interface MessagePromptResult {
  packet: Packet;
  /** Everything the model was handed in place of the history, as text ("" for nothing), for showing and saving. */
  sent: string;
  /** Estimated tokens of `sent` as the model gets it. */
  tokens: number;
  prompt: AssembledPrompt;
  /**
   * The search_history tool for this turn. The prefetched call came from it, so the model running the same query again
   * gets the same text. It leaves out the turns that ride along raw, since the model already has them word for word.
   */
  search: (query: string) => string;
}

/**
 * One message's prompt, the same code for every entry point: build the packet, leave it out when it found nothing
 * older, then the recent turns and the message. With profile.packetAs "tools", the packet's search is a real
 * search_history call in `prompt.prefetch` instead of retrieved units in the block.
 */
export function messagePrompt({ system, sendAs, note, ...input }: MessagePromptInput): MessagePromptResult {
  const packet = buildPacket(input);
  const current = input.history.find((s) => s.id === input.currentSessionId);
  const skip: SearchSkip | undefined = current && { sessionId: current.id, from: current.turns.length - packet.recentTurns.length };
  const search = (query: string) => searchHistory(input.history, query, input.profile, input.embed, skip);
  const message = sendAs ?? input.message;

  if (input.profile.packetAs !== "tools" || input.profile.maxToolRounds <= 0) {
    const sent = [packetEmpty(packet.text) ? "" : packet.text, note ?? ""].filter(Boolean).join("\n\n");
    const prompt = assemblePrompt({ system, packet: sent, recentTurns: packet.recentTurns, message });
    if (!sent) prompt.messages.shift();
    return { packet, sent, tokens: sent ? packet.tokens : 0, prompt, search };
  }

  // The call runs whenever the packet would have searched and there's older history to search: an empty result is the
  // tool's own "No matches.", which tells the model as much as the block's not-found line did.
  const older = (skip?.from ?? 0) > 0 || input.history.some((s) => s.id !== current?.id && s.turns.length);
  const query = packet.resolution.query;
  const result = packet.retrieved && older ? search(query) : undefined;
  const head = result === undefined ? (packetEmpty(packet.head) ? "" : packet.head) : `${packet.head}\n\n${PREFETCH_NOTE}`;
  const block = [head, note ?? ""].filter(Boolean).join("\n\n");
  const prompt = assemblePrompt({ system, packet: block, recentTurns: packet.recentTurns, message });
  if (!block) prompt.messages.shift();
  if (result !== undefined)
    prompt.prefetch = [
      { role: "assistant", content: [{ type: "tool_use", id: PREFETCH_ID, name: SEARCH_TOOL.name, input: { query } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: PREFETCH_ID, content: result }] },
    ];
  const sent = [block, result === undefined ? "" : `search_history "${query}" returned:\n${result}`].filter(Boolean).join("\n\n");
  return { packet, sent, tokens: estimateTokens(sent), prompt, search };
}
