// LFM3 1.7B as the eval reader, on a local server instead of Tilde. The reader is core's localProvider, the provider the
// web chat runs on the device: toLFM3 renders the prompt, fromLFM3 reads the reply, and the window check, the cut-off
// rule and the tools-off retry are core's. Only the token generator changes: a LocalModel that sends core's prompt text
// to llama.cpp, Ollama or LM Studio with no server-side chat template, the same GGUF and Tilde's sampling settings.

import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { ContextFullError, localProvider, PROFILES, type LocalModel, type Provider } from "@beep/core";

/** The file the web chat downloads (apps/web/src/local.ts, pinned to a revision), with its sha256 from Hugging Face. */
export const LFM3_GGUF = {
  name: "LFM3 1.7B",
  file: "LFM3-1.7B-QAD-Q4_0.gguf",
  url: "https://huggingface.co/LiquidAI/LFM3-1.7B-GGUF/resolve/cd0c74c575b5c416f3011b5b4c298077f26ca8c2/LFM3-1.7B-QAD-Q4_0.gguf",
  bytes: 1_049_615_680,
  sha256: "43a7d09a0e9cba91b63eb7052488b9564569bddfd65754d2e426465e572a7452",
};

/**
 * What Tilde samples with when the app passes nothing (it passes nothing): the GGUF's general.sampling.temp (0.1),
 * top_k (50) and penalty_repeat (1.1), top-p 1, the penalty over the last 64 tokens (prompt included), applied
 * penalty → top-k → temperature. Not greedy, so two runs differ.
 */
export const SAMPLING = { temperature: 0.1, topK: 50, topP: 1, repeatPenalty: 1.1, repeatLastN: 64 };

export type LocalApi = "llamacpp" | "ollama" | "lmstudio";
export const LOCAL_APIS: LocalApi[] = ["llamacpp", "ollama", "lmstudio"];
export const DEFAULT_URL: Record<LocalApi, string> = { llamacpp: "http://localhost:8080", ollama: "http://localhost:11434", lmstudio: "http://localhost:1234" };
/** The name evals/scripts/lfm3-ollama.sh gives the model in Ollama, and the README's `lms load --identifier`. llama.cpp serves one model and ignores it. */
export const DEFAULT_MODEL = "lfm3-beep";
/**
 * The context Ollama and LM Studio load the model with. They have no tokenize endpoint, so a prompt is counted by
 * reading it (a one-token call); a server loaded at exactly 6,000 would cut a longer prompt before counting it. Core
 * holds every call to the profile's 6,000 either way.
 */
export const SERVER_CTX = 8192;

/**
 * A server that can't be reached or answers 408, 429 or 5xx is tried again, as the API client is (10 retries with
 * backoff), only slower, since a local server may be loading the model: 1, 2, 4, 8, then 15 seconds, about 1.75
 * minutes in all. One that still fails is an outage: left out of accuracy and counted apart, like the API's.
 */
export const RETRY = { retries: 10, firstMs: 1000, maxMs: 15_000 };

export interface ServerOptions {
  api: LocalApi;
  url?: string;
  model?: string;
  /** The window core holds calls to: small-local's, as the app loads Tilde with. */
  ctx?: number;
  retry?: Retry;
}

export interface Retry {
  retries: number;
  firstMs: number;
  maxMs: number;
  /** Told before each wait. Default: a line on stderr, so a stalled run says why. */
  onRetry?: (attempt: number, waitMs: number, err: Error) => void;
}

/** The reader: core's localProvider over a local server, named and profiled as the app's on-device model. */
export function localReader(o: ServerOptions): Provider {
  const llm = serverModel(o);
  return localProvider(LFM3_GGUF.name, async () => llm, { profile: PROFILES.smallLocal.name });
}

/** Core's LocalModel over one of the three servers. */
export function serverModel({ api, url = DEFAULT_URL[api], model = DEFAULT_MODEL, ctx = PROFILES.smallLocal.contextWindow, retry = RETRY }: ServerOptions): LocalModel {
  const base = url.replace(/\/+$/, "");
  const post = (url: string, body: unknown, signal?: AbortSignal) => postRetrying(url, body, signal, retry);
  // localProvider counts the prompt, then generates it, and the turn loop counts each request before it: one count per text.
  const counted = new Map<string, unknown[]>();
  const remember = (prompt: string, items: unknown[]) => {
    if (counted.size > 16) counted.delete(counted.keys().next().value!);
    counted.set(prompt, items);
    return items;
  };
  const tokens = (n: number) => Array.from({ length: n }, () => 0);
  const full = (n: number, err: unknown): never => {
    throw new ContextFullError(`The server refused a ${n ? `${n}-token ` : ""}prompt as too big for its window: ${String((err as Error)?.message ?? err)}`, n, ctx);
  };

  if (api === "llamacpp") {
    const sampling = {
      temperature: SAMPLING.temperature,
      top_k: SAMPLING.topK,
      top_p: SAMPLING.topP,
      repeat_penalty: SAMPLING.repeatPenalty,
      repeat_last_n: SAMPLING.repeatLastN,
      // llama.cpp's other samplers, off, in Tilde's order.
      min_p: 0,
      typical_p: 1,
      presence_penalty: 0,
      frequency_penalty: 0,
      dry_multiplier: 0,
      xtc_probability: 0,
      top_n_sigma: -1,
      samplers: ["penalties", "top_k", "temperature"],
    };
    return {
      model: { ctx },
      // The model's own tokenizer, special tokens parsed as Tilde does. The ids are what /completion reads, so the
      // count and the prompt can't disagree.
      async items(prompt) {
        const hit = counted.get(prompt);
        if (hit) return hit;
        const res = (await post(`${base}/tokenize`, { content: prompt, add_special: false, parse_special: true })) as { tokens: number[] };
        return remember(prompt, res.tokens);
      },
      async generate(prompt, { maxTokens, signal, onToken }) {
        const ids = await this.items(prompt);
        const res = (await post(`${base}/completion`, { prompt: ids, n_predict: maxTokens, cache_prompt: true, stream: false, ...sampling }, signal).catch((err) =>
          (err as HttpError).body?.includes("exceed_context_size") ? full(ids.length, err) : Promise.reject(err),
        )) as { content: string; tokens_predicted: number };
        for (let i = 0; i < res.tokens_predicted; i++) onToken?.("");
        return res.content;
      },
    };
  }

  if (api === "ollama") {
    const call = (prompt: string, numPredict: number, signal?: AbortSignal) =>
      post(
        `${base}/api/generate`,
        {
          model,
          prompt,
          // No template: the prompt is core's toLFM3 text as it is.
          raw: true,
          stream: false,
          keep_alive: "30m",
          options: {
            num_ctx: SERVER_CTX,
            num_predict: numPredict,
            temperature: SAMPLING.temperature,
            top_k: SAMPLING.topK,
            top_p: SAMPLING.topP,
            min_p: 0,
            typical_p: 1,
            repeat_penalty: SAMPLING.repeatPenalty,
            repeat_last_n: SAMPLING.repeatLastN,
            stop: ["<|im_end|>"],
          },
        },
        signal,
      ) as Promise<{ response: string; prompt_eval_count?: number; eval_count?: number }>;
    return {
      model: { ctx },
      // Ollama has no tokenize endpoint: a one-token call reads the prompt and reports its size, and the real call
      // after it reuses the cache.
      async items(prompt) {
        const hit = counted.get(prompt);
        if (hit) return hit;
        const n = (await call(prompt, 1)).prompt_eval_count ?? 0;
        if (n < prompt.length / 8) throw new Error(`Ollama counted ${n} prompt tokens for ${prompt.length} characters, too few to be the whole prompt (it may count only what wasn't cached), so the window can't be checked.`);
        // At the server's own window the prompt was cut before it was counted: it's over core's window either way.
        return remember(prompt, tokens(n >= SERVER_CTX - 1 ? SERVER_CTX : n));
      },
      async generate(prompt, { maxTokens, signal, onToken }) {
        const res = await call(prompt, maxTokens, signal);
        for (let i = 0; i < (res.eval_count ?? 0); i++) onToken?.("");
        return res.response;
      },
    };
  }

  const complete = (prompt: string, maxTokens: number, signal?: AbortSignal) =>
    post(
      `${base}/v1/completions`,
      {
        model,
        // /v1/completions applies no prompt template (LM Studio's docs), so this is core's toLFM3 text as it is.
        prompt,
        max_tokens: maxTokens,
        stream: false,
        temperature: SAMPLING.temperature,
        top_k: SAMPLING.topK,
        top_p: SAMPLING.topP,
        min_p: 0,
        repeat_penalty: SAMPLING.repeatPenalty,
        stop: ["<|im_end|>"],
      },
      signal,
    ).catch((err) => ((err as HttpError).body && /context|too long|exceed/i.test((err as HttpError).body!) ? full(0, err) : Promise.reject(err))) as Promise<{
      choices: { text: string }[];
      usage?: { prompt_tokens?: number; completion_tokens?: number };
    }>;
  return {
    model: { ctx },
    // No tokenize endpoint here either: a one-token completion reports the prompt's size.
    async items(prompt) {
      const hit = counted.get(prompt);
      if (hit) return hit;
      const n = (await complete(prompt, 1)).usage?.prompt_tokens ?? 0;
      if (n < prompt.length / 8) throw new Error(`LM Studio counted ${n} prompt tokens for ${prompt.length} characters, too few to be the whole prompt, so the window can't be checked.`);
      return remember(prompt, tokens(n >= SERVER_CTX - 1 ? SERVER_CTX : n));
    },
    async generate(prompt, { maxTokens, signal, onToken }) {
      const res = await complete(prompt, maxTokens, signal);
      for (let i = 0; i < (res.usage?.completion_tokens ?? 0); i++) onToken?.("");
      return res.choices[0]?.text ?? "";
    },
  };
}

type HttpError = Error & { status?: number; body?: string; unreachable?: boolean; outage?: boolean };

/** What's worth trying again: no connection, a dropped one, or the server saying it's busy or broken. */
const passing = (err: HttpError) =>
  err.name !== "AbortError" && (Boolean(err.unreachable) || (([408, 429].includes(err.status ?? 0) || (err.status ?? 0) >= 500) && !/exceed|too long|context (?:length|size)/i.test(err.body ?? "")));

/** `post`, tried again on a passing failure (RETRY); one that outlasts the retries is marked an outage (evals' isOutage). */
export async function postRetrying(url: string, body: unknown, signal: AbortSignal | undefined, retry: Retry = RETRY): Promise<unknown> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await post(url, body, signal);
    } catch (err) {
      const e = err as HttpError;
      if (!passing(e)) throw err;
      if (attempt >= retry.retries) throw Object.assign(e, { outage: true, message: `${e.message} (tried ${retry.retries + 1} times)` });
      const wait = Math.min(retry.firstMs * 2 ** attempt, retry.maxMs);
      (retry.onRetry ?? ((n, ms, x) => console.error(`${x.message} Trying again in ${Math.round(ms / 1000)}s (retry ${n} of ${retry.retries}).`)))(attempt + 1, wait, e);
      await sleep(wait, signal);
    }
  }
}

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(new DOMException("Aborted", "AbortError"));
    const t = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => (clearTimeout(t), reject(new DOMException("Aborted", "AbortError"))), { once: true });
  });

/**
 * A JSON POST with no timeout: on a CPU a 6K prompt and a 600-token answer can take minutes, past fetch's 5-minute
 * header timeout, since these replies aren't streamed.
 */
export function post(url: string, body: unknown, signal?: AbortSignal): Promise<unknown> {
  const u = new URL(url);
  const data = Buffer.from(JSON.stringify(body));
  return new Promise((resolve, reject) => {
    const req = (u.protocol === "https:" ? httpsRequest : httpRequest)(u, { method: "POST", headers: { "content-type": "application/json", "content-length": data.length }, signal }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        if ((res.statusCode ?? 500) >= 400) return reject(Object.assign(new Error(`${u.host}${u.pathname} answered ${res.statusCode}: ${text.slice(0, 300)}`), { status: res.statusCode, body: text }));
        try {
          resolve(JSON.parse(text));
        } catch {
          reject(new Error(`${u.host}${u.pathname} sent something that isn't JSON: ${text.slice(0, 200)}`));
        }
      });
      res.on("error", (err) => reject(err.name === "AbortError" ? new DOMException("Aborted", "AbortError") : Object.assign(err, { unreachable: true })));
    });
    req.on("error", (err) => reject(err.name === "AbortError" ? new DOMException("Aborted", "AbortError") : Object.assign(err, { message: `Can't reach ${u.host}: ${err.message || (err as { code?: string }).code || err.name}. Is the server running?`, unreachable: true })));
    req.end(data);
  });
}
