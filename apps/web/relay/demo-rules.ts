// The demo worker's rules (demo.ts), apart so tests can import them: a worker module exports only its handler.

export const MODEL = "claude-haiku-5-5";
// The same as the claude profile's answerTokens, so a demo reply is cut where a real one would be.
export const MAX_OUTPUT = 4000;
export const MAX_BODY = 120_000;
// Haiku 5.5 list prices per token for prompts up to 100K tokens (MAX_BODY keeps every request under that).
const PRICE = { input: 0.1e-6, output: 0.5e-6, cacheRead: 0.01e-6, cacheWrite: 0.125e-6 };
export const ORIGINS = ["https://kealjones.com", "http://localhost:5173", "http://localhost:4173"];

/** What a reply cost, from its usage block. */
export function costOf(u: { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number } = {}): number {
  return (u.input_tokens ?? 0) * PRICE.input + (u.output_tokens ?? 0) * PRICE.output + (u.cache_read_input_tokens ?? 0) * PRICE.cacheRead + (u.cache_creation_input_tokens ?? 0) * PRICE.cacheWrite;
}

/** The request as it's sent on: only the fields the chat uses, Haiku, a capped reply, and no server tools. Undefined when it isn't a chat request. */
export function demoRequest(body: unknown): Record<string, unknown> | undefined {
  const b = body as Record<string, unknown> | null;
  if (!b || !Array.isArray(b.messages) || !b.messages.length) return undefined;
  const tools = Array.isArray(b.tools) ? b.tools.filter((t) => t && typeof t === "object" && "input_schema" in t) : undefined;
  const choice = b.tool_choice as { type?: string; name?: string } | undefined;
  const keepChoice = choice && (choice.type !== "tool" || tools?.some((t) => (t as { name?: string }).name === choice.name));
  return {
    model: MODEL,
    max_tokens: Math.min(Math.max(1, Number(b.max_tokens) || MAX_OUTPUT), MAX_OUTPUT),
    ...(b.system ? { system: b.system } : {}),
    messages: b.messages,
    ...(tools?.length ? { tools } : {}),
    ...(tools?.length && keepChoice ? { tool_choice: choice } : {}),
  };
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
 * Whether a request starts one of the visitor's messages, not a tool round of one: the chat's own request (it offers
 * bash) whose last message is the user's, with no tool results in it. Background calls (a look-back, a review) don't count.
 */
export function startsTurn(body: Record<string, unknown>): boolean {
  const tools = Array.isArray(body.tools) ? (body.tools as { name?: string }[]) : [];
  const last = Array.isArray(body.messages) ? (body.messages.at(-1) as { role?: string; content?: unknown } | undefined) : undefined;
  const results = Array.isArray(last?.content) && (last!.content as { type?: string }[]).some((b) => b?.type === "tool_result");
  return tools.some((t) => t?.name === "bash") && last?.role === "user" && !results;
}
