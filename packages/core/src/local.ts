// A model running in this browser: LFM3 through Tilde (github.com/KealJones/tilde), a WebGPU engine. Tilde takes a
// prompt string and gives back text, so this file is the chat template: the Messages API request goes through
// toOpenAI (the same mapping the OpenAI-compatible providers use), then into LFM3's own format, tool calls included.
// Rendered the way LFM3's chat_template.jinja renders it (LiquidAI/LFM3-1.7B on Hugging Face).

import { toOpenAI, type ModelCall, type ModelReply, type Provider, type ReplyBlock } from "./providers.ts";

/** The part of a loaded Tilde model this uses. Core never imports Tilde: the web app loads it and passes it in. */
export interface LocalModel {
  generate(
    prompt: string,
    o: { maxTokens: number; stop?: string[]; snapshotAt?: number; signal?: AbortSignal; onToken?: (text: string) => void },
  ): Promise<string>;
  /** The prompt as the items the model reads (token ids). */
  items(prompt: string): unknown[];
  model: { ctx: number };
}

const BOS = "<|startoftext|>";

type OpenAIMessage = { role: string; content?: unknown; tool_calls?: { function: { name: string; arguments: string } }[] };

/** Python's json.dumps spacing (", " and ": "), which the template's tojson uses. */
const pyJson = (v: unknown): string =>
  Array.isArray(v)
    ? `[${v.map(pyJson).join(", ")}]`
    : v && typeof v === "object"
      ? `{${Object.entries(v).filter(([, x]) => x !== undefined).map(([k, x]) => `${JSON.stringify(k)}: ${pyJson(x)}`).join(", ")}}`
      : JSON.stringify(v ?? null);

/** A tool call argument as the template writes it: strings as they are, everything else as JSON. */
const argText = (v: unknown) => (typeof v === "string" ? v : typeof v === "boolean" || v === null ? String(v) : typeof v === "object" ? pyJson(v) : String(v));

const textOf = (content: unknown): string =>
  typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content.map((p: { type?: string; text?: string }) => (p.type === "text" ? (p.text ?? "") : "[An image was attached, but this model can't see images.]")).join("\n\n")
      : "";

/**
 * A Messages API request as LFM3's prompt: the system prompt with the tools in a <tools> block, then each message in
 * ChatML. Earlier answers get an empty <think></think>, as the template gives them; thinking is off for the reply too,
 * since a phone writes about 12 tokens a second.
 */
export function toLFM3(req: ModelCall): string {
  const body = toOpenAI(req);
  const tools = (body.tools ?? []).map((t) => pyJson(t.function));
  const [first, ...rest] = body.messages as OpenAIMessage[];
  const system = [textOf(first?.content), tools.length ? `<tools>\n${tools.join("\n")}\n</tools>` : ""].filter(Boolean).join("\n\n");
  let out = BOS + (system ? `<|im_start|>system\n${system}<|im_end|>\n` : "");
  for (const m of rest) {
    if (m.role === "assistant") {
      const text = textOf(m.content);
      const calls = (m.tool_calls ?? []).map((c) => {
        const args = JSON.parse(c.function.arguments || "{}") as Record<string, unknown>;
        const params = Object.entries(args).map(([k, v]) => `<parameter=${k}>\n${argText(v)}\n</parameter>\n`).join("");
        return `<tool_call>\n<function=${c.function.name}>\n${params}</function>\n</tool_call>`;
      });
      out += `<|im_start|>assistant\n<think></think>${text.includes("</think>") ? text.split("</think>").pop()!.trim() : text}${calls.join("\n\n")}<|im_end|>\n`;
    } else if (m.role === "tool") out += `<|im_start|>tool\n<tool_response>\n${textOf(m.content)}\n</tool_response><|im_end|>\n`;
    else out += `<|im_start|>${m.role}\n${textOf(m.content)}<|im_end|>\n`;
  }
  return `${out}<|im_start|>assistant\n<think></think>`;
}

const CALL = /<tool_call>\s*<function=([^\n>]+)>([\s\S]*?)<\/function>\s*<\/tool_call>/g;
const PARAM = /<parameter=([^>\n]+)>\n?([\s\S]*?)\n?<\/parameter>/g;

/**
 * LFM3's reply in the Messages API's shape: <tool_call> blocks become tool_use blocks, the rest is the text. A
 * parameter the tool's schema doesn't type as a string is read as JSON when it parses. `cut`: the reply ran out of tokens.
 */
export function fromLFM3(text: string, tools: ModelCall["tools"] = [], cut = false): ModelReply {
  const reply = text.includes("</think>") ? text.split("</think>").pop()! : text;
  const calls: ReplyBlock[] = [...reply.matchAll(CALL)].map((c) => {
    const name = c[1]!.trim();
    const props = ((tools.find((t) => t.name === name)?.input_schema as { properties?: Record<string, { type?: string }> })?.properties) ?? {};
    const input: Record<string, unknown> = {};
    for (const [, key, value] of c[2]!.matchAll(PARAM)) input[key!.trim()] = parseValue(value!, props[key!.trim()]?.type);
    return { type: "tool_use", id: `toolu_local_${crypto.randomUUID().slice(0, 12)}`, name, input };
  });
  // Calls come out of the text, and so does one cut off before it closed.
  const said = reply.replace(CALL, "").replace(/<tool_call>[\s\S]*$/, "").trim();
  const content: ReplyBlock[] = [...(said ? [{ type: "text", text: said }] : []), ...calls];
  return { content, stop_reason: calls.length ? "tool_use" : cut ? "max_tokens" : "end_turn" };
}

function parseValue(value: string, type?: string): unknown {
  if (type === "string" || !type) return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

// One call at a time per loaded model: Tilde keeps one conversation state on the GPU.
const queues = new WeakMap<LocalModel, Promise<unknown>>();

/** A model in this browser. `load` gives the loaded model, or throws saying why it can't (no WebGPU, not downloaded). */
export function localProvider(name: string, load: () => Promise<LocalModel>): Provider {
  return {
    name,
    serverTools: false,
    metered: false,
    async call(req) {
      const llm = await load();
      const run = (queues.get(llm) ?? Promise.resolve()).catch(() => {}).then(() => generate(name, llm, req));
      queues.set(llm, run);
      return run;
    },
  };
}

async function generate(name: string, llm: LocalModel, req: ModelCall): Promise<ModelReply> {
  const prompt = toLFM3(req);
  const n = llm.items(prompt).length;
  const room = llm.model.ctx - n;
  if (room < 16) throw new Error(`This message needs ${n} tokens, more than ${name}'s ${llm.model.ctx}. Pick the Small profile in Settings, or send fewer recent turns.`);
  const maxTokens = Math.min(req.maxTokens, room);
  let out = 0;
  let text: string;
  try {
    // snapshotAt: the next round of this turn starts with this whole prompt, so the model picks up from here.
    text = await llm.generate(prompt, { maxTokens, stop: req.toolChoice === "none" ? ["<tool_call>"] : [], snapshotAt: n - 1, signal: req.signal, onToken: () => void out++ });
  } catch (err) {
    if ((err as Error)?.name === "AbortError") throw err;
    throw new Error(`${name} stopped: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (req.signal?.aborted) throw new DOMException("Aborted", "AbortError");
  const reply = fromLFM3(text, req.tools, out >= maxTokens);
  // With tools off, a call it starts anyway is dropped (generation stops at its first tag).
  if (req.toolChoice === "none" && reply.stop_reason === "tool_use") {
    reply.content = reply.content.filter((b) => b.type !== "tool_use");
    reply.stop_reason = "end_turn";
  }
  return { ...reply, usage: { input_tokens: n, output_tokens: out } };
}
