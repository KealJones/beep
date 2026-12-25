// The demo worker's rules (demo.ts), apart so tests can import them: a worker module exports only its handler.

export const MODEL = "claude-haiku-5-5";
// The same as the claude profile's answerTokens, so a demo reply is cut where a real one would be.
export const MAX_OUTPUT = 4000;
/** Bytes of UTF-8, as sent, attached files apart. */
export const MAX_BODY = 120_000;
/** The most the attached images and PDFs can add, as base64: several photos the app has shrunk. */
export const MAX_FILES = 6_000_000;
/** The longest prompt sent on, in tokens: past it Haiku 5.5 costs five times as much, whole request included. */
export const MAX_INPUT = 100_000;
// Haiku 5.5 list prices per token (platform.claude.com/docs/en/about-claude/pricing, checked 2026-12-24), for prompts
// up to MAX_INPUT. Cache writes are the 5-minute kind, the only one demoRequest lets through.
const PRICE = { input: 0.1e-6, output: 0.5e-6, cacheRead: 0.01e-6, cacheWrite: 0.125e-6 };
const LONG_PROMPT = 5;
export const ORIGINS = ["https://kealjones.com", "http://localhost:5173", "http://localhost:4173"];

export interface Usage { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number }

/** What a reply cost, from its usage block. A prompt's length, cached parts included, picks the price of all of it. */
export function costOf(u: Usage = {}): number {
  const { input_tokens: input = 0, output_tokens: output = 0, cache_read_input_tokens: read = 0, cache_creation_input_tokens: write = 0 } = u;
  return (input * PRICE.input + output * PRICE.output + read * PRICE.cacheRead + write * PRICE.cacheWrite) * (input + read + write > MAX_INPUT ? LONG_PROMPT : 1);
}

/** The most a request can cost: its whole prompt written to the cache, and a reply of max_tokens. */
export const worstCost = (inputTokens: number, body: DemoBody) => costOf({ cache_creation_input_tokens: inputTokens, output_tokens: body.max_tokens });

interface Block { type?: string; text?: unknown; content?: unknown; source?: { type?: string; media_type?: string; data?: unknown }; [k: string]: unknown }
interface Message { role: "user" | "assistant"; content: string | Block[] }
export interface DemoBody {
  model: string;
  max_tokens: number;
  system: string | { type: "text"; text: string; cache_control?: { type: "ephemeral" } }[];
  messages: Message[];
  tools?: { name: string; description?: string; input_schema: unknown }[];
  tool_choice?: { type: "none" };
}

// How Beep's system prompts start (core's systemPrompt, REVIEW_SYSTEM and LOOK_BACK_SYSTEM): only the start, since the
// app deploys without this worker and the rest gets reworded. Anyone can copy it; the spending caps are the hard limit.
const CHAT = "You are the assistant in Beep";
const BACKGROUND = ["You check a chat assistant's draft reply", "You look back over one stretch of a chat"];
// Every tool the app defines itself: core's toolDefs, the turn loop's own, the look-back's, and the web stand-ins.
const TOOLS = new Set(["bash", "search_history", "recall", "read_registers", "resolve_reference", "search_files", "remember", "add_hook", "job_status", "recent_calls", "checkpoint", "plan", "done", "standing_rule", "gist", "ask_web_search", "ask_web_fetch"]);

const systemText = (system: unknown) => (typeof system === "string" ? system : Array.isArray(system) && system.length === 1 && system[0]?.type === "text" && typeof system[0].text === "string" ? (system[0].text as string) : "");

/** Whether a request is a chat message or a round of one, not a background call (a look-back, a reply check). */
export const isChat = (body: DemoBody) => systemText(body.system).startsWith(CHAT);

/** A content block the app sends: files only as base64, and no cache_control (a 1-hour one costs more to write). */
function okBlock(role: string, b: Block | null): boolean {
  if (!b || typeof b !== "object" || "cache_control" in b) return false;
  if (b.type === "text") return typeof b.text === "string";
  if (role === "assistant") return b.type === "tool_use" || b.type === "thinking" || b.type === "redacted_thinking";
  if (b.type === "tool_result") return b.content === undefined || typeof b.content === "string";
  const kind = b.type === "image" ? /^image\/(png|jpeg|gif|webp)$/ : b.type === "document" ? /^application\/pdf$/ : undefined;
  return !!kind && b.source?.type === "base64" && typeof b.source.data === "string" && kind.test(String(b.source.media_type));
}

const okMessage = (m: Message | null) =>
  !!m && (m.role === "user" || m.role === "assistant") && Object.keys(m).every((k) => k === "role" || k === "content") &&
  (typeof m.content === "string" || (Array.isArray(m.content) && m.content.every((b) => okBlock(m.role, b))));

/** The request as it's sent on: only the fields and tools the chat uses, Haiku, and a capped reply. Undefined when it isn't one of Beep's. */
export function demoRequest(body: unknown): DemoBody | undefined {
  const b = body as Record<string, unknown> | null;
  if (!b || !Array.isArray(b.messages) || !b.messages.length || !b.messages.every(okMessage)) return undefined;
  const messages = b.messages as Message[];
  const text = systemText(b.system);
  if (!text.startsWith(CHAT) && !(BACKGROUND.some((s) => text.startsWith(s)) && messages.length === 1 && typeof messages[0]!.content === "string")) return undefined;
  // The app sends its web search and fetch too (server tools): dropped, as is any tool this worker doesn't know yet.
  const tools = (Array.isArray(b.tools) ? (b.tools as Record<string, unknown>[]) : [])
    .filter((t) => t && !("type" in t) && TOOLS.has(t.name as string) && t.input_schema)
    .map((t) => ({ name: t.name as string, ...(typeof t.description === "string" ? { description: t.description } : {}), input_schema: t.input_schema }));
  const none = (b.tool_choice as { type?: string } | undefined)?.type === "none";
  return {
    model: MODEL,
    max_tokens: Math.min(Math.max(1, Math.floor(Number(b.max_tokens)) || MAX_OUTPUT), MAX_OUTPUT),
    system: typeof b.system === "string" ? text : [{ type: "text", text, ...((b.system as Block[])[0]!.cache_control ? { cache_control: { type: "ephemeral" as const } } : {}) }],
    messages,
    ...(tools.length ? { tools } : {}),
    ...(tools.length && none ? { tool_choice: { type: "none" as const } } : {}),
  };
}

export const bytesOf = (s: string) => new TextEncoder().encode(s).length;
// The most one image takes on Haiku 5.5, whatever its size (platform.claude.com/docs/en/build-with-claude/vision).
const IMAGE_TOKENS = 4784;

/** The attached images and PDFs. Only these two are priced by what they are; everything else counts by its bytes. */
const filesIn = (body: DemoBody) => body.messages.flatMap((m) => (typeof m.content === "string" ? [] : m.content.filter((b) => b.type === "image" || b.type === "document")));
/** Whether a request (`bytes` long) is more than the demo sends on. */
export function tooLong(body: DemoBody, bytes: number): boolean {
  const files = filesIn(body).reduce((n, b) => n + String(b.source!.data).length, 0);
  return files > MAX_FILES || bytes - files > MAX_BODY;
}

/** At most how many tokens the prompt is: a token is at least a byte. Infinity with a PDF, whose size says nothing about its text. */
export function inputBound(body: DemoBody): number {
  const files = filesIn(body);
  if (files.some((b) => b.type === "document")) return Infinity;
  const data = files.reduce((n, b) => n + String(b.source!.data).length, 0);
  return bytesOf(JSON.stringify(body)) - data + files.length * IMAGE_TOKENS + 1000; // 1000: the API's own tool prompt, about 400.
}

export const RATINGS = ["love", "like", "meh", "nope"] as const;
/** Most feedback one visitor can leave in a day. */
export const FEEDBACK_PER_DAY = 5;

/** A feedback post as it's stored: a rating from RATINGS, text and contact trimmed and capped. Undefined when it's neither. */
export function feedbackRow(body: unknown): { rating: string | null; text: string; contact: string; used: number; version: string } | undefined {
  const b = (body ?? {}) as Record<string, unknown>;
  const str = (v: unknown, max: number) => (typeof v === "string" ? v.trim().slice(0, max) : "");
  const rating = RATINGS.includes(b.rating as never) ? (b.rating as string) : null;
  const text = str(b.text, 2000);
  if (!rating && !text) return undefined;
  const used = Math.min(Math.max(0, Math.floor(Number(b.used) || 0)), 100);
  return { rating, text, contact: str(b.contact, 200), used, version: str(b.version, 20) };
}

/** Messages one visitor gets a day: the app's DEMO_MESSAGES, kept here so clearing the browser doesn't reset them. */
export const DEMO_TURNS = 10;

/**
 * The chat up to the user's latest message, tool rounds left off: the same for every request of one message, so it
 * names the message when the app doesn't (a side thread right after a reload).
 */
export const messageKey = (body: DemoBody) =>
  JSON.stringify(body.messages.slice(0, body.messages.findLastIndex((m) => m.role === "user" && (typeof m.content === "string" || !m.content.some((b) => b.type === "tool_result"))) + 1));

/** The network a visitor is counted by: the address, or an IPv6 one's /64, since one connection gets all of it. */
export function networkOf(ip: string): string {
  if (!ip.includes(":")) return ip;
  const [head, tail] = ip.toLowerCase().split("::").map((s) => s.split(":").filter(Boolean));
  return [...head!, ...(tail ? [...Array<string>(Math.max(0, 8 - head!.length - tail.length)).fill("0"), ...tail] : [])].slice(0, 4).join(":");
}
