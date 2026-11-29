// Assembles what the model is sent, in the fixed order that keeps the cached prefix stable:
// system prompt and tools, then the packet, then the recent turns, then the new message.

import type { Turn } from "./chat.ts";
import { buildPacket, type BuildPacketInput, type Packet } from "./packet.ts";

export interface PromptParts {
  system: string;
  packet: string;
  recentTurns: Turn[];
  message: string;
}

export interface AssembledPrompt {
  system: string;
  messages: Turn[];
}

export function assemblePrompt({ system, packet, recentTurns, message }: PromptParts): AssembledPrompt {
  // Back-to-back turns from the same role are fine: the API joins them into one.
  return {
    system,
    // Only role and content go to the API; a turn's time is for the packet.
    messages: [{ role: "user", content: `<packet>\n${packet}\n</packet>` }, ...recentTurns.map(({ role, content }) => ({ role, content })), { role: "user", content: message }],
  };
}

/** The message as the model gets it: the current time first, when there is one. Every entry point sends it this way. */
export const withNow = (message: string, now?: string) => (now ? `Current date: ${now}\n\n${message}` : message);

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
  /** When the message is sent, written like Turn.time. The model gets it ahead of the message, so it can tell how long ago retrieved turns were. */
  now?: string;
  /** A note added to the end of the packet, like the web chat's list of open side threads. */
  note?: string;
}

/**
 * One message's prompt, the same code for every entry point: build the packet, leave it out when it found nothing
 * older, then the recent turns and the message. `sent` is the packet text the model saw ("" for none).
 */
export function messagePrompt({ system, now, note, ...input }: MessagePromptInput): { packet: Packet; sent: string; prompt: AssembledPrompt } {
  const packet = buildPacket(input);
  const sent = [packetEmpty(packet.text) ? "" : packet.text, note ?? ""].filter(Boolean).join("\n\n");
  const prompt = assemblePrompt({ system, packet: sent, recentTurns: packet.recentTurns, message: withNow(input.message, now) });
  if (!sent) prompt.messages.shift();
  return { packet, sent, prompt };
}
