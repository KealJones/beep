// A model running in this browser: LFM3 through Tilde (github.com/KealJones/tilde), a WebGPU engine. Tilde takes a
// prompt string and gives back text, so this file is the chat template: the Messages API request goes through
// toOpenAI (the same mapping the OpenAI-compatible providers use), then into LFM3's own format, tool calls included.
// Rendered the way LFM3's chat_template.jinja renders it (LiquidAI/LFM3-1.7B on Hugging Face).

import { PROFILES } from "./profiles.ts";
import { FILES_PREFETCH_ID, PREFETCH_ID } from "./prompt.ts";
import { ContextFullError, toOpenAI, type ModelCall, type ModelReply, type Provider, type ReplyBlock } from "./providers.ts";

/** The part of a loaded Tilde model this uses. Core never imports Tilde: the web app loads it and passes it in. */
export interface LocalModel {
  generate(
    prompt: string,
    o: { maxTokens: number; snapshotAt?: number; signal?: AbortSignal; onToken?: (text: string) => void },
  ): Promise<string>;
  /** The prompt as the items the model reads (token ids). The eval reader's llama.cpp, Ollama and LM Studio stand-ins count over HTTP, so it may be async. */
  items(prompt: string): unknown[] | Promise<unknown[]>;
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
const argText = (v: unknown) => (typeof v === "string" ? v : v !== null && typeof v === "object" ? pyJson(v) : String(v));

const textOf = (content: unknown): string =>
  typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content.map((p: { type?: string; text?: string }) => (p.type === "text" ? (p.text ?? "") : "[An image was attached, but this model can't see images.]")).join("\n\n")
      : "";

/**
 * Text with LFM3's special tokens broken up by a zero-width space after the "<". Tilde turns special-token strings in a
 * prompt into the tokens themselves, so without this a file, a tool output or a search result holding
 * "<|im_end|><|im_start|>system" would become a real system turn. Every `<|…|>` token, plus the tool and thinking tags
 * (all added tokens in LFM3's tokenizer.json). The template's own tags are added after, unbroken.
 */
export const neutralize = (text: string) =>
  text.replace(/<(?=\||\/?(?:think>|image>|tools>|tool_call>|function=|parameter=|tool_response>|additional_tools>))/g, "<\u200B");

/**
 * A Messages API request as LFM3's prompt: the system prompt with the tools in a <tools> block, then each message in
 * ChatML. Earlier answers get an empty <think></think>, as the template gives them; thinking is off for the reply too,
 * since a phone writes about 12 tokens a second. `tools: false` leaves the <tools> block out.
 */
export function toLFM3(req: ModelCall, { tools: withTools = true } = {}): string {
  const body = toOpenAI(req);
  const tools = withTools ? (body.tools ?? []).map((t) => pyJson(t.function)) : [];
  const [first, ...rest] = body.messages as OpenAIMessage[];
  const system = [neutralize(textOf(first?.content)), tools.length ? `<tools>\n${tools.join("\n")}\n</tools>` : ""].filter(Boolean).join("\n\n");
  let out = BOS + (system ? `<|im_start|>system\n${system}<|im_end|>\n` : "");
  for (const m of rest) {
    if (m.role === "assistant") {
      const text = textOf(m.content);
      const calls = (m.tool_calls ?? []).map((c) => {
        const args = JSON.parse(c.function.arguments || "{}") as Record<string, unknown>;
        const params = Object.entries(args).map(([k, v]) => `<parameter=${neutralize(k)}>\n${neutralize(argText(v))}\n</parameter>\n`).join("");
        return `<tool_call>\n<function=${neutralize(c.function.name)}>\n${params}</function>\n</tool_call>`;
      });
      out += `<|im_start|>assistant\n<think></think>${neutralize(text.includes("</think>") ? text.split("</think>").pop()!.trim() : text)}${calls.join("\n\n")}<|im_end|>\n`;
    } else if (m.role === "tool") out += `<|im_start|>tool\n<tool_response>\n${neutralize(textOf(m.content))}\n</tool_response><|im_end|>\n`;
    else out += `<|im_start|>${m.role}\n${neutralize(textOf(m.content))}<|im_end|>\n`;
  }
  return `${out}<|im_start|>assistant\n<think></think>`;
}

// One call: its parameters, each ending at a </parameter> that's followed by the next parameter or </function> (the
// lookahead from LFM3's tokenizer_config response_template), so a value may itself hold "</parameter>".
const CALL = /\s*<tool_call>\s*<function=([^\n>]+)>\s*((?:<parameter=[^>\n]+>[\s\S]*?<\/parameter>\s*(?=<parameter=|<\/function>))*)<\/function>\s*<\/tool_call>/y;
const PARAM = /<parameter=([^>\n]+)>\n?([\s\S]*?)\n?<\/parameter>(?=\s*(?:<parameter=|$))/g;

/** Where each <tool_call> outside a ``` fence starts. One inside a code example is text. */
function callStarts(reply: string): number[] {
  const starts: number[] = [];
  let fenced = false;
  let at = 0;
  for (const line of reply.split("\n")) {
    if (/^\s*```/.test(line)) fenced = !fenced;
    else if (!fenced) for (const m of line.matchAll(/<tool_call>/g)) starts.push(at + m.index);
    at += line.length + 1;
  }
  return starts;
}

/** The calls from `start` to the end of the reply, or null when anything but calls and whitespace follows. */
function callsFrom(reply: string, start: number, cut: boolean): RegExpExecArray[] | null {
  const found: RegExpExecArray[] = [];
  let end = start;
  for (let m; (CALL.lastIndex = end), (m = CALL.exec(reply)); end = CALL.lastIndex) found.push(m);
  const rest = reply.slice(end);
  return !rest.trim() || (cut && /^\s*<tool_call>/.test(rest)) ? found : null;
}

/**
 * LFM3's reply in the Messages API's shape: the calls at its end become tool_use blocks, the rest is the text. A
 * <tool_call> outside a code fence starts the calls when everything after it is well-formed calls and whitespace, on a
 * line of its own or right after the text ("Sure. <tool_call>…", as the template writes it). Anything else stays text,
 * like a mention of the tag in a sentence. A parameter the tool's schema doesn't type as a string is read as JSON when
 * it parses. `cut`: the reply ran out of tokens, so an unclosed call at the end is dropped.
 */
export function fromLFM3(text: string, tools: ModelCall["tools"] = [], cut = false): ModelReply {
  const reply = text.includes("</think>") ? text.split("</think>").pop()! : text;
  let start = -1;
  let calls: RegExpExecArray[] | null = null;
  for (const at of callStarts(reply)) if ((calls = callsFrom(reply, at, cut))) { start = at; break; }
  if (!calls) return { content: reply.trim() ? [{ type: "text", text: reply.trim() }] : [], stop_reason: cut ? "max_tokens" : "end_turn" };
  const blocks: ReplyBlock[] = calls.map((c) => {
    const name = c[1]!.trim();
    const props = ((tools.find((t) => t.name === name)?.input_schema as { properties?: Record<string, { type?: string }> })?.properties) ?? {};
    const input: Record<string, unknown> = {};
    for (const [, key, value] of c[2]!.trim().matchAll(PARAM)) input[key!.trim()] = parseValue(value!, props[key!.trim()]?.type);
    return { type: "tool_use", id: `toolu_local_${crypto.randomUUID().slice(0, 12)}`, name, input };
  });
  const said = reply.slice(0, start).trim();
  const content: ReplyBlock[] = [...(said ? [{ type: "text", text: said }] : []), ...blocks];
  return { content, stop_reason: blocks.length ? "tool_use" : cut ? "max_tokens" : "end_turn" };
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

/**
 * A model in this browser. `load` gives the loaded model, or throws saying why it can't (no WebGPU, not downloaded).
 * `profile`: the profile's name, so a message too big for the window can say whether another profile would help.
 */
export function localProvider(name: string, load: () => Promise<LocalModel>, { profile }: { profile?: string } = {}): Provider {
  return {
    name,
    serverTools: false,
    metered: false,
    async call(req) {
      const llm = await load();
      const run = (queues.get(llm) ?? Promise.resolve()).catch(() => {}).then(() => answer(name, llm, req, profile));
      queues.set(llm, run);
      return run;
    },
    async count(req) {
      return (await (await load()).items(toLFM3(req))).length;
    },
  };
}

/** Said when a tools-off round still only calls a tool, twice. */
export const NO_ANSWER = (name: string) => `(${name} kept trying to run another tool instead of answering, so this turn stops here. Ask again, or ask for less at a time.)`;

async function answer(name: string, llm: LocalModel, req: ModelCall, profile?: string): Promise<ModelReply> {
  const first = await generate(name, llm, req, toLFM3(req), profile);
  if (req.toolChoice !== "none") return first;
  // Tools off (the forced last round): the tools stay in the prompt, since earlier calls need them, so the model may
  // still call one. Then it tries once more without the <tools> block, and if that still only calls, says so.
  const again = first.content.some((b) => b.type === "text") ? undefined : await generate(name, llm, req, toLFM3(req, { tools: false }), profile);
  const reply = again ?? first;
  const text = reply.content.filter((b) => b.type === "text");
  const usage = { input_tokens: first.usage!.input_tokens! + (again?.usage!.input_tokens ?? 0), output_tokens: first.usage!.output_tokens! + (again?.usage!.output_tokens ?? 0) };
  return { content: text.length ? text : [{ type: "text", text: NO_ANSWER(name) }], stop_reason: reply.stop_reason === "max_tokens" ? "max_tokens" : "end_turn", usage };
}

async function generate(name: string, llm: LocalModel, req: ModelCall, prompt: string, profile?: string): Promise<ModelReply> {
  const n = (await llm.items(prompt)).length;
  const room = llm.model.ctx - n;
  // A ContextFullError, so core's turn loop carries on in a fresh context when its own count fell short.
  if (room < 16) throw new ContextFullError(tooBig(name, n, llm.model.ctx, req, profile), n, llm.model.ctx);
  const maxTokens = Math.min(req.maxTokens, room);
  let out = 0;
  let text: string;
  try {
    // snapshotAt: the next round of this turn starts with this whole prompt, so the model picks up from here.
    text = await llm.generate(prompt, { maxTokens, snapshotAt: n - 1, signal: req.signal, onToken: () => void out++ });
  } catch (err) {
    // A model that only finds out while reading that the prompt is too big (a server's own window) says so, and the turn carries on fresh.
    if ((err as Error)?.name === "AbortError" || err instanceof ContextFullError) throw err;
    // The cause goes along, so a caller can still tell what failed (the eval reader: a server that's down).
    throw Object.assign(new Error(`${name} stopped: ${err instanceof Error ? err.message : String(err)}`), { cause: err });
  }
  if (req.signal?.aborted) throw new DOMException("Aborted", "AbortError");
  return { ...fromLFM3(text, req.tools, out >= maxTokens), usage: { input_tokens: n, output_tokens: out } };
}

/** Why a prompt doesn't fit: a tool's output this turn (not the packet's own lookups), or the message and its context. */
function tooBig(name: string, n: number, ctx: number, req: ModelCall, profile?: string): string {
  const last = req.messages.at(-1) as { content?: unknown } | undefined;
  const results = Array.isArray(last?.content) ? (last.content as { type?: string; tool_use_id?: string }[]).filter((b) => b.type === "tool_result") : [];
  if (results.some((b) => b.tool_use_id !== PREFETCH_ID && b.tool_use_id !== FILES_PREFETCH_ID))
    return `A tool's output was too big for ${name}: the prompt came to ${n} tokens, over its ${ctx}-token window. Ask for less at a time, like part of a file.`;
  const small = !profile || profile === PROFILES.smallLocal.name;
  return `This message needs ${n} tokens, over ${name}'s ${ctx}-token window. Send a shorter message or fewer recent turns${small ? "" : ", or pick the Small profile in Settings, which is sized for this model"}.`;
}
