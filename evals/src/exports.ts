// Reads real chat exports into one shape, so evals can mine and replay them. Shapes, told apart by their fields:
//   Claude.ai      conversations.json: an array of chats with chat_messages (Settings, Privacy, Export data)
//   ChatGPT        conversations-NNN.json: arrays of chats with a mapping tree (Settings, Data controls, Export)
//   Claude Code    claude_code_cloud/channels/messages.json: channel messages, from the same Claude.ai export
// Anything else (voice audio, summaries, routines, session transcripts of tool calls) is skipped: it has no back and forth.
// The files are real chats, so they live under evals/data/, which git ignores.

import { readFileSync } from "node:fs";
import { estimateTokens, type Turn } from "@beep/core";

export interface ExportTurn extends Turn {
  /** ISO time the message was sent, when the export has it. */
  time?: string;
}

export interface ExportChat {
  source: "claude" | "chatgpt" | "claude-code";
  id: string;
  title: string;
  /** ISO time the chat started. */
  created: string;
  turns: ExportTurn[];
  /**
   * Roughly what the chat put in the model's context, per turn, tool calls and thinking included (Claude only: ChatGPT's
   * export drops tool traffic). Where the running sum passes the window, the chat must have been compacted.
   */
  contextTokens?: number[];
}

interface ClaudeChat {
  uuid: string;
  name?: string;
  created_at: string;
  chat_messages: { sender: string; text?: string; content?: ClaudeBlock[]; created_at?: string }[];
}
interface ClaudeBlock {
  type: string;
  text?: string;
  thinking?: string;
  input?: unknown;
  content?: { text?: string }[];
}
interface GptNode {
  parent?: string | null;
  message?: { author: { role: string }; create_time?: number | null; content?: { content_type?: string; parts?: unknown[] }; metadata?: { is_visually_hidden_from_conversation?: boolean } } | null;
}
interface GptChat {
  id?: string;
  conversation_id?: string;
  title?: string;
  create_time?: number;
  current_node?: string;
  mapping: Record<string, GptNode>;
}
interface ChannelMessage {
  channel_id: string;
  author_account_uuid?: string | null;
  text?: string | null;
  created_at: string;
}

const iso = (seconds?: number | null) => (seconds ? new Date(seconds * 1000).toISOString() : undefined);

/** Consecutive messages from one side become one turn, as a reader sees them; empty ones drop. */
function turnsOf(messages: ExportTurn[]): ExportTurn[] {
  const out: ExportTurn[] = [];
  for (const m of messages) {
    const content = m.content.trim();
    if (!content) continue;
    const last = out.at(-1);
    if (last?.role === m.role) last.content += `\n\n${content}`;
    else out.push({ ...m, content });
  }
  return out;
}

// Everything a Claude block put in context, as text, for sizing.
const blockText = (b: ClaudeBlock): string =>
  b.type === "text" ? (b.text ?? "") : b.type === "thinking" ? (b.thinking ?? "") : b.type === "tool_use" ? JSON.stringify(b.input ?? "") : b.type === "tool_result" ? (b.content ?? []).map((x) => x.text ?? "").join("") : "";

export function fromClaude(chats: ClaudeChat[]): ExportChat[] {
  return chats.map((c) => {
    const messages = [...c.chat_messages].sort((a, b) => (a.created_at ?? "").localeCompare(b.created_at ?? ""));
    const turns: ExportTurn[] = [];
    const contextTokens: number[] = [];
    for (const m of messages) {
      const role = m.sender === "human" ? "user" : "assistant";
      // `text` holds "This block is not supported" stubs for tool and thinking blocks; the text blocks are the reply.
      const content = (m.content?.length ? m.content.filter((b) => b.type === "text").map((b) => b.text ?? "").join("\n\n") : (m.text ?? "")).trim();
      const size = estimateTokens((m.content ?? []).map(blockText).join("\n") || content);
      if (turns.at(-1)?.role === role) {
        turns.at(-1)!.content = [turns.at(-1)!.content, content].filter(Boolean).join("\n\n");
        contextTokens[contextTokens.length - 1]! += size;
      } else {
        turns.push({ role, content, time: m.created_at });
        contextTokens.push(size);
      }
    }
    // Empty turns (a reply that was all tool calls) keep their size, so the running sum stays right; they drop from turns.
    const keep = turns.map((t) => t.content.length > 0);
    return { source: "claude", id: c.uuid, title: c.name || "", created: c.created_at, turns: turns.filter((_, i) => keep[i]), contextTokens: foldDropped(contextTokens, keep) };
  });
}

/** Moves the size of each dropped turn onto the next kept one. */
function foldDropped(sizes: number[], keep: boolean[]): number[] {
  const out: number[] = [];
  let carry = 0;
  sizes.forEach((n, i) => {
    if (keep[i]) out.push(n + carry), (carry = 0);
    else carry += n;
  });
  if (carry && out.length) out[out.length - 1]! += carry;
  return out;
}

export function fromChatGPT(chats: GptChat[]): ExportChat[] {
  return chats.map((c) => {
    // The mapping is a tree (edits and regenerations branch it); the thread shown is current_node back to the root.
    const path: GptNode[] = [];
    for (let id = c.current_node; id && c.mapping[id]; id = c.mapping[id]!.parent ?? undefined) path.unshift(c.mapping[id]!);
    const messages = path.flatMap((n): ExportTurn[] => {
      const m = n.message;
      const role = m?.author.role;
      if (!m || (role !== "user" && role !== "assistant") || m.metadata?.is_visually_hidden_from_conversation) return [];
      const type = m.content?.content_type;
      if (type !== "text" && type !== "multimodal_text") return [];
      const content = (m.content?.parts ?? []).filter((p): p is string => typeof p === "string").join("\n");
      return [{ role, content, time: iso(m.create_time) }];
    });
    return { source: "chatgpt", id: c.id ?? c.conversation_id ?? "", title: c.title ?? "", created: iso(c.create_time) ?? "", turns: turnsOf(messages) };
  });
}

export function fromChannels(messages: ChannelMessage[]): ExportChat[] {
  const byChannel = new Map<string, ChannelMessage[]>();
  for (const m of messages) byChannel.set(m.channel_id, [...(byChannel.get(m.channel_id) ?? []), m]);
  return [...byChannel].map(([id, msgs]) => {
    msgs.sort((a, b) => a.created_at.localeCompare(b.created_at));
    return {
      source: "claude-code",
      id,
      title: "",
      created: msgs[0]!.created_at,
      turns: turnsOf(msgs.map((m) => ({ role: m.author_account_uuid ? "user" : "assistant", content: m.text ?? "", time: m.created_at }))),
    };
  });
}

/** Parsed JSON from one export file, as chats; [] for a file that isn't a chat export. */
export function chatsOf(data: unknown): ExportChat[] {
  const first = Array.isArray(data) ? data[0] : undefined;
  if (first?.chat_messages) return fromClaude(data as ClaudeChat[]);
  if (first?.mapping) return fromChatGPT(data as GptChat[]);
  const nested = (data as { claude_code_cloud?: unknown[] } | null)?.claude_code_cloud;
  if (Array.isArray(nested) && (nested[0] as ChannelMessage | undefined)?.channel_id && "text" in (nested[0] as object)) return fromChannels(nested as ChannelMessage[]);
  return [];
}

export function readExports(paths: string[]): { chats: ExportChat[]; skipped: string[] } {
  const chats: ExportChat[] = [];
  const skipped: string[] = [];
  for (const path of paths) {
    const found = chatsOf(JSON.parse(readFileSync(path, "utf8")));
    if (found.length) chats.push(...found);
    else skipped.push(path);
  }
  return { chats: chats.filter((c) => c.turns.length), skipped };
}
