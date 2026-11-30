// Assembles what the model is sent, in the fixed order that keeps the cached prefix stable:
// system prompt and tools, then the packet, then the recent turns, then the new message.

import type { Turn } from "./chat.ts";
import { readRegisters, REGISTERS_TOOL, RESOLVE_TOOL, resolveReference } from "./lookups.ts";
import { buildPacket, searchHistory, turnView, type BuildPacketInput, type Packet, type TurnView } from "./packet.ts";
import type { Profile } from "./profiles.ts";
import { lookupSymbols, type SymbolIndex, type SymbolItem, type SymbolLookup } from "./symbols.ts";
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

/** Said on a forced last round (tools off), so the model reports where it got to instead of returning nothing. */
export const LAST_ROUND_NOTE =
  "No more tool calls this turn. Reply to the user now in plain text: what you did, where it stands, and what's left.";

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

/** The lookup tools every entry point offers the model, besides find_code (which needs the user's files). */
export const LOOKUP_TOOLS = [SEARCH_TOOL, REGISTERS_TOOL, RESOLVE_TOOL];

/** This turn's lookup tools. Each reads the same turn the packet builder read, so a rerun in the same turn returns identical text. */
export interface TurnLookups {
  /**
   * search_history. The prefetched call came from it, so the model running the same query again gets the same text.
   * It leaves out the turns that ride along raw, since the model already has them word for word.
   */
  search: (query: string) => string;
  /** read_registers: this turn's registers, as the packet builder holds them. */
  registers: (kind?: string) => string;
  /** resolve_reference: what the resolver makes of a message (the current one by default), as the packet's line says it. */
  resolve: (message?: string) => string;
  /** find_code, when there's a code index. */
  code?: (query: string) => string;
}

/**
 * The lookups for one message, from the view the packet builder reads (turnView). messagePrompt passes the view its packet
 * used, so it's built once a turn; an entry point with no packet (the evals' bare arm) leaves it out and gets one on first use.
 */
export function turnLookups(input: BuildPacketInput, view?: TurnView): TurnLookups {
  const at = () => (view ??= turnView(input));
  const index = input.code;
  return {
    search: (query) => {
      const { current, recentStart } = at();
      return searchHistory(input.history, query, input.profile, input.embed, current && { sessionId: current.id, from: recentStart });
    },
    registers: (kind) => readRegisters(at(), input.history, input.profile.packetTokens, kind),
    resolve: (message) => resolveReference(at(), message ?? input.message),
    code: index && ((query) => findCode(index, query, input.profile).text || NO_CODE),
  };
}

/** Runs one lookup tool call by name (find_code aside: it needs the user's files); undefined when the name isn't one this turn has. */
export function runLookup(name: string, input: Record<string, unknown>, lookups: Partial<TurnLookups>): string | undefined {
  const text = (key: string) => (typeof input[key] === "string" && input[key] ? (input[key] as string) : undefined);
  if (name === SEARCH_TOOL.name) return lookups.search?.(text("query") ?? "");
  if (name === REGISTERS_TOOL.name) return lookups.registers?.(text("kind"));
  if (name === RESOLVE_TOOL.name) return lookups.resolve?.(text("message"));
  return undefined;
}

export interface MessagePromptResult extends TurnLookups {
  packet: Packet;
  /** Everything the model was handed in place of the history, as text ("" for nothing), for showing and saving. */
  sent: string;
  /** Estimated tokens of `sent` as the model gets it. */
  tokens: number;
  /** The <packet> block's text alone ("" when none was sent); `sent` also has the prefetched calls flattened in. */
  block: string;
  /** The tool calls made for the model before it saw the message (packetAs "tools"), exactly as sent: name, input, result. */
  prefetched: { id: string; name: string; input: { query: string }; result: string }[];
  prompt: AssembledPrompt;
  /** Definitions the model was handed, in the block or through find_code. */
  codeItems: SymbolItem[];
}

/**
 * One message's prompt, the same code for every entry point: build the packet, leave it out when it found nothing
 * older, then the recent turns and the message. With profile.packetAs "tools", the packet's lookups are real tool
 * calls in `prompt.prefetch` (search_history, and find_code when the message names code) instead of sections of the block.
 */
export function messagePrompt({ system, sendAs, note, ...input }: MessagePromptInput): MessagePromptResult {
  const tools = input.profile.packetAs === "tools" && input.profile.maxToolRounds > 0;
  // In tools mode the code lookup is its own call, so the block gets no Code section.
  // One view for the packet and this turn's tools, so the registers are read once and both see the same turn.
  const view = turnView(input);
  const packet = buildPacket(tools ? { ...input, code: undefined } : input, view);
  const { current } = view;
  const lookups = turnLookups(input, view);
  const { search } = lookups;
  const index = input.code;
  const message = sendAs ?? input.message;

  if (!tools) {
    const sent = [packetEmpty(packet.text) ? "" : packet.text, note ?? ""].filter(Boolean).join("\n\n");
    const prompt = assemblePrompt({ system, packet: sent, recentTurns: packet.recentTurns, message });
    if (!sent) prompt.messages.shift();
    return { ...lookups, packet, sent, tokens: sent ? packet.tokens : 0, block: sent, prefetched: [], prompt, codeItems: packet.code };
  }

  const calls: { id: string; name: string; query: string; result: string }[] = [];
  // Search runs whenever the packet would have searched and there's older history to search: an empty result is the
  // tool's own "No matches.", which tells the model as much as the block's not-found line did.
  const older = packet.recentTurns.length < (current?.turns.length ?? 0) || input.history.some((s) => s.id !== current?.id && s.turns.length);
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
      { role: "assistant", content: calls.map((c) => ({ type: "tool_use" as const, id: c.id, name: c.name, input: { query: c.query } })) },
      { role: "user", content: calls.map((c) => ({ type: "tool_result" as const, tool_use_id: c.id, content: c.result })) },
    ];
  const sent = [block, ...calls.map((c) => `${c.name} "${c.query}" returned:\n${c.result}`)].filter(Boolean).join("\n\n");
  const prefetched = calls.map((c) => ({ id: c.id, name: c.name, input: { query: c.query }, result: c.result }));
  return { ...lookups, packet, sent, tokens: estimateTokens(sent), block, prefetched, prompt, codeItems: lookup?.items ?? [] };
}
