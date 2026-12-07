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
