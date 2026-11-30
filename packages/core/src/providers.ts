// The model call, one shape for every provider. Messages, tools and replies stay in the Messages API's shape
// (Anthropic's) everywhere else, prefetched tool calls included; a provider turns them into its own wire format and back.

import { PROFILES, type Profile } from "./profiles.ts";

/** One request to a model, in the Messages API's shape. */
export interface ModelCall {
  model: string;
  system: string;
  /** Messages API messages: string content, or text, image, document, tool_use and tool_result blocks. */
  messages: unknown[];
  /** Messages API tool definitions. Server tools (ones with a `type`, like web_search) only work on Anthropic. */
  tools?: { name: string; [k: string]: unknown }[];
  /** "none": the tools stay defined, since earlier tool calls need them, but the model may only answer. */
  toolChoice?: "none";
  maxTokens: number;
  signal?: AbortSignal;
}

/** A reply block, in the Messages API's shape. */
export interface ReplyBlock {
  type: string;
  text?: string;
  id?: string;
  name?: string;
  input?: Record<string, unknown>;
  tool_use_id?: string;
  content?: unknown;
}

/** A reply, in the Messages API's shape: `stop_reason` is "tool_use" when it called tools. */
export interface ModelReply {
  content: ReplyBlock[];
  stop_reason?: string;
  usage?: { input_tokens?: number; output_tokens?: number; [k: string]: unknown };
}

export interface Provider {
  /** For error messages, like "Groq". */
  name: string;
  /** Runs Anthropic's server tools (web search and fetch) on its side. */
  serverTools: boolean;
  /** Bills at core's PRICES, so its calls count toward the spending cap and the cost meter. */
  metered: boolean;
  call(req: ModelCall, doFetch?: typeof fetch): Promise<ModelReply>;
}

/** Claude through the Messages API, straight from the browser. */
export function anthropicProvider(key: string): Provider {
  return {
    name: "Anthropic",
    serverTools: true,
    metered: true,
    async call(req, doFetch = fetch) {
      const res = await doFetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        signal: req.signal,
        headers: {
          "content-type": "application/json",
          "x-api-key": key,
          "anthropic-version": "2023-06-01",
          "anthropic-dangerous-direct-browser-access": "true",
        },
        body: JSON.stringify({
          model: req.model,
          max_tokens: req.maxTokens,
          // The system prompt and tools are the same every turn, so they're cached; the packet after them changes.
          system: [{ type: "text", text: req.system, cache_control: { type: "ephemeral" } }],
          messages: req.messages,
          ...(req.tools ? { tools: req.tools } : {}),
          ...(req.toolChoice ? { tool_choice: { type: req.toolChoice } } : {}),
        }),
      });
      const body = await res.json().catch(() => null);
      if (!res.ok) throw new Error(errorOf(body) ?? `Anthropic API error ${res.status}`);
      return body as ModelReply;
    },
  };
}

/** Any OpenAI-compatible chat-completions API: Groq, Gemini, OpenRouter, Cloudflare Workers AI and others. */
export function openAIProvider({ name, baseUrl, key }: { name: string; baseUrl: string; key: string }): Provider {
  return {
    name,
    serverTools: false,
    metered: false,
    async call(req, doFetch = fetch) {
      const res = await doFetch(`${baseUrl.replace(/\/+$/, "")}/chat/completions`, {
        method: "POST",
        signal: req.signal,
        headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
        body: JSON.stringify(toOpenAI(req)),
      });
      const body = await res.json().catch(() => null);
      if (!res.ok) throw new Error(errorOf(body) ?? `${name} error ${res.status}`);
      return fromOpenAI(body);
    },
  };
}

/** The error message in an API's error body: OpenAI's and Anthropic's `error.message`, Cloudflare's `errors`, Gemini's array. */
function errorOf(body: unknown): string | undefined {
  const b = (Array.isArray(body) ? body[0] : body) as { error?: { message?: string } | string; errors?: { message?: string }[] } | null;
  return (typeof b?.error === "string" ? b.error : b?.error?.message) ?? b?.errors?.[0]?.message;
}

type Block = ReplyBlock & { source?: { media_type?: string; data?: string }; title?: string; is_error?: boolean };
type OpenAIMessage = { role: string; content?: unknown; tool_calls?: unknown[]; tool_call_id?: string };

/** A Messages API request as a chat-completions body. */
export function toOpenAI(req: ModelCall) {
  const messages: OpenAIMessage[] = [{ role: "system", content: req.system }];
  const add = (m: OpenAIMessage) => {
    const last = messages.at(-1)!;
    // Back-to-back plain messages from one role are joined, as the Messages API does; not every server takes them apart.
    if (messages.length > 1 && last.role === m.role && (m.role === "user" || m.role === "assistant") && !last.tool_calls && !m.tool_calls) last.content = joined(last.content, m.content);
    else messages.push(m);
  };
  for (const m of req.messages as { role: string; content: string | Block[] }[]) {
    if (typeof m.content === "string") {
      add({ role: m.role, content: m.content });
      continue;
    }
    if (m.role === "assistant") {
      const text = m.content.filter((b) => b.type === "text").map((b) => b.text).join("");
      const calls = m.content.filter((b) => b.type === "tool_use").map((b) => ({ id: b.id, type: "function", function: { name: b.name, arguments: JSON.stringify(b.input ?? {}) } }));
      add(calls.length ? { role: "assistant", content: text || null, tool_calls: calls } : { role: "assistant", content: text });
      continue;
    }
    // A user message: tool results first, each its own "tool" message, then whatever the user sent with them.
    for (const b of m.content.filter((b) => b.type === "tool_result")) messages.push({ role: "tool", tool_call_id: b.tool_use_id, content: `${b.is_error ? "Error: " : ""}${resultText(b.content)}` });
    const parts = m.content.flatMap((b): unknown[] => {
      if (b.type === "text") return [{ type: "text", text: b.text }];
      if (b.type === "image") return [{ type: "image_url", image_url: { url: `data:${b.source?.media_type};base64,${b.source?.data}` } }];
      if (b.type === "document") return [{ type: "text", text: `[A PDF${b.title ? `, ${b.title},` : ""} was attached, but this model can't read PDFs.]` }];
      return [];
    });
    if (parts.length) add({ role: "user", content: parts.every((p) => (p as { type: string }).type === "text") ? parts.map((p) => (p as { text: string }).text).join("\n\n") : parts });
  }
  const tools = req.tools?.filter((t) => !t.type || t.type === "custom").map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.input_schema } }));
  return {
    model: req.model,
    max_tokens: req.maxTokens,
    messages,
    ...(tools?.length ? { tools } : {}),
    ...(tools?.length && req.toolChoice ? { tool_choice: req.toolChoice } : {}),
  };
}

const resultText = (content: unknown): string =>
  typeof content === "string" ? content : Array.isArray(content) ? content.map((c: { text?: string }) => c.text ?? "").join("\n") : JSON.stringify(content ?? "");

/** Two contents of one role as one: text joins with a blank line, anything with images becomes a list of parts. */
function joined(a: unknown, b: unknown): unknown {
  if (typeof a === "string" && typeof b === "string") return `${a}\n\n${b}`;
  const parts = (c: unknown) => (typeof c === "string" ? [{ type: "text", text: c }] : (c as unknown[]) ?? []);
  return [...parts(a), ...parts(b)];
}

/** A chat-completions reply in the Messages API's shape, tool calls as tool_use blocks. */
export function fromOpenAI(body: unknown): ModelReply {
  const b = body as { choices?: { message?: { content?: unknown; tool_calls?: { id?: string; function?: { name?: string; arguments?: string } }[] }; finish_reason?: string }[]; usage?: { prompt_tokens?: number; completion_tokens?: number } } | null;
  const choice = b?.choices?.[0];
  const msg = choice?.message ?? {};
  const text = typeof msg.content === "string" ? msg.content : Array.isArray(msg.content) ? msg.content.map((c: { text?: string }) => c.text ?? "").join("") : "";
  const calls = (msg.tool_calls ?? []).map((c, i) => ({ type: "tool_use", id: c.id || `call_${i}`, name: c.function?.name ?? "", input: parseArgs(c.function?.arguments) }));
  const content: ReplyBlock[] = [...(text ? [{ type: "text", text }] : []), ...calls];
  // Some servers say "stop" even with tool calls, so the calls decide.
  const stop = calls.length ? "tool_use" : choice?.finish_reason === "length" ? "max_tokens" : (choice?.finish_reason ?? "end_turn");
  return { content, stop_reason: stop === "stop" ? "end_turn" : stop, usage: { input_tokens: b?.usage?.prompt_tokens ?? 0, output_tokens: b?.usage?.completion_tokens ?? 0 } };
}

function parseArgs(args?: string): Record<string, unknown> {
  try {
    const v = JSON.parse(args || "{}");
    return v && typeof v === "object" ? v : {};
  } catch {
    return {};
  }
}

/**
 * The profile a model runs by default: claude, except for models of 4B parameters or fewer by their name (like
 * "lfm-3-1.7b"), which get small-local. Active-parameter counts like "a3b" don't count.
 */
export function profileFor(model: string): Profile {
  if (/claude/i.test(model)) return PROFILES.claude;
  const sizes = [...model.toLowerCase().matchAll(/(?<![a-z\d.])(\d+(?:\.\d+)?)b(?![a-z\d])/g)].map((m) => Number(m[1]));
  return sizes.length && Math.max(...sizes) <= 4 ? PROFILES.smallLocal : PROFILES.claude;
}
