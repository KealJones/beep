// The LFM3 eval reader (`--backend local`): core's localProvider over a fake llama.cpp, Ollama or LM Studio. The prompt
// each server gets is core's toLFM3 text for the request the app's loop builds, tool calls come back through fromLFM3,
// and a prompt too big for the window carries on in a fresh context, as in the app.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { readFileSync } from "node:fs";
import { budgetLine, CHECKPOINT_TOOL, ContextFullError, messagePrompt, NO_WEB_NOTE, PLAN_TOOL, PROFILES, replyTokens, sessionTime, toLFM3, upfrontNote, type Profile, type Session } from "@beep/core";
import type { Question } from "../src/longmemeval.ts";
import { readerSystem, runArm } from "../src/arms.ts";
import { READER_TOOLS } from "../src/tools.ts";
import { embedderFor } from "../src/embedder.ts";
import { EstimatingModel } from "../src/estimate.ts";
import { LFM3_GGUF, localReader, RETRY, SAMPLING, SERVER_CTX, serverModel, type Retry } from "../src/local.ts";
import { runEval, summarize } from "../src/run.ts";

const profile = PROFILES.smallLocal;
const question: Question = {
  id: "q1",
  type: "single-session-user",
  question: "Where is my sister moving?",
  date: "2023/05/30 (Tue) 23:40",
  answer: "Denver",
  abstention: false,
  sessions: [
    ...Array.from({ length: 6 }, (_, i): Session => ({
      id: `f${i}`,
      date: `2023/04/0${i + 1} (Sat) 10:00`,
      turns: [
        { role: "user", content: `help me plan garden bed ${i}, tomatoes and basil` },
        { role: "assistant", content: `Bed ${i}: tomatoes need six hours of sun. ${"Water deeply twice a week. ".repeat(10)}` },
      ],
    })),
    { id: "a", date: "2023/04/20 (Thu) 09:00", turns: [{ role: "user", content: "my sister is moving to Denver next month" }, { role: "assistant", content: "Exciting news for her!" }] },
  ],
  evidence: { sessions: ["a"], turns: ["a#0"] },
};
// The reader's tools on a provider without server tools: the web chat's list (#47) less the web stand-ins (#27).
const localTools = READER_TOOLS.filter((t) => t.name !== "web_search" && t.name !== "web_fetch");
const CALL = "<tool_call>\n<function=search_history>\n<parameter=query>\nsister moving\n</parameter>\n</function>\n</tool_call>";

/** A fake server. Its tokenizer is one token per 4 characters, so a count is the prompt's length / 4, rounded up. */
async function fake(handle: (path: string, body: Record<string, any>, prompt: string) => { status?: number; json: unknown }, extra = (_text: string) => 0, port = 0) {
  const table: string[] = [];
  const bodies: { path: string; body: Record<string, any>; prompt: string }[] = [];
  const server: Server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const body = JSON.parse(raw);
      if (req.url === "/tokenize") {
        const ids = [...(body.content.match(/[\s\S]{1,4}/g) ?? []).map((piece: string) => table.push(piece) - 1), ...Array(extra(body.content)).fill(table.push("") - 1)];
        return res.end(JSON.stringify({ tokens: ids }));
      }
      const prompt: string = Array.isArray(body.prompt) ? body.prompt.map((id: number) => table[id]).join("") : body.prompt;
      bodies.push({ path: req.url!, body, prompt });
      const out = handle(req.url!, body, prompt);
      res.writeHead(out.status ?? 200, { "content-type": "application/json" }).end(JSON.stringify(out.json));
    });
  });
  await new Promise<void>((r) => server.listen(port, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  return { url, bodies, close: () => new Promise((r) => server.close(r)) };
}
const tokens = (s: string) => Math.ceil(s.length / 4);
const llama = (content: string) => ({ json: { content, tokens_predicted: tokens(content), stop_type: "eos" } });
const cfg = (url: string, api: "llamacpp" | "ollama" | "lmstudio" = "llamacpp") => ({ model: new EstimatingModel(false), reader: "lfm3-1.7b", profile, provider: localReader({ api, url }) });

test("llama.cpp: the first prompt is core's toLFM3 text for the request the app's loop builds, sent as the server's own token ids with Tilde's sampling", async () => {
  const s = await fake((_, __, prompt) => llama(prompt.includes("<tool_response>\nsister") || /<function=search_history>[\s\S]*<function=search_history>/.test(prompt) ? "Your sister is moving to Denver." : CALL));
  try {
    // packet-tools: the packet's lookups as a prefetched call (the block is the default since #49).
    const result = await runArm("packet-tools", question, cfg(s.url));
    assert.equal(result.answer, "Your sister is moving to Denver.");
    assert.equal(result.toolCalls, 1);
    assert.ok(result.calls.every((c) => c.purpose === "reader" && c.cost === 0));

    // The request the app's runTurn sends on small-local: the packet and prefetched search, the search tool plus
    // checkpoint and plan, the up-front note (without the shell's file line: the reader has no shell) and the budget line.
    const tools: Profile = { ...profile, packetAs: "tools" };
    const { prompt } = messagePrompt({ system: "", history: question.sessions, message: question.question, profile: tools, embed: embedderFor(tools), topics: { now: sessionTime({ id: question.date }), welcome: {} } });
    assert.ok(prompt.prefetch.length, "the packet made a prefetched search_history call");
    const system = readerSystem(question, localTools, tools, [NO_WEB_NOTE]);
    const req = { model: "lfm3-1.7b", system: `${system}\n\n${upfrontNote(profile, false)}`, messages: [...prompt.messages, ...prompt.prefetch], tools: [...localTools, CHECKPOINT_TOOL, PLAN_TOOL] as { name: string; [k: string]: unknown }[], maxTokens: replyTokens(profile) };
    const used = tokens(toLFM3(req));
    const first = s.bodies[0]!;
    assert.equal(first.path, "/completion");
    assert.equal(first.prompt, toLFM3({ ...req, system: `${req.system}\n\n${budgetLine(used + 30, profile)}` }));
    assert.ok(first.prompt.startsWith("<|startoftext|><|im_start|>system\n"));
    assert.ok(first.prompt.endsWith("<|im_start|>assistant\n<think></think>"));
    // The app's answer cap, within the room left in the 6K window.
    assert.equal(first.body.n_predict, Math.min(replyTokens(profile), 6000 - tokens(first.prompt)));
    assert.deepEqual(
      { t: first.body.temperature, k: first.body.top_k, p: first.body.top_p, r: first.body.repeat_penalty, n: first.body.repeat_last_n, min: first.body.min_p, order: first.body.samplers },
      { t: SAMPLING.temperature, k: SAMPLING.topK, p: 1, r: SAMPLING.repeatPenalty, n: 64, min: 0, order: ["penalties", "top_k", "temperature"] },
    );
    // The model's XML call ran, and its result came back as a tool response in LFM3's format.
    const second = s.bodies[1]!.prompt;
    assert.ok(second.startsWith(first.prompt.slice(0, first.prompt.indexOf("Context: "))));
    assert.match(second, /<\|im_start\|>assistant\n<think><\/think><tool_call>\n<function=search_history>\n<parameter=query>\nsister moving\n<\/parameter>/);
    assert.match(second, /<\|im_start\|>tool\n<tool_response>\n[\s\S]*Denver[\s\S]*<\/tool_response><\|im_end\|>/);
  } finally {
    await s.close();
  }
});

test("llama.cpp: a round the server says won't fit carries on in a fresh context with a checkpoint, as in the app", async () => {
  let n = 0;
  const s = await fake((_, __, prompt) => {
    n++;
    if (/<function=checkpoint>/.test(prompt)) return llama("Denver, from the fresh context.");
    // Round two (after the search) is over the server's own window.
    if (n === 2) return { status: 400, json: { error: { code: 400, message: "request (6100 tokens) exceeds the available context size (6000 tokens), try increasing it", type: "exceed_context_size_error" } } };
    return llama(CALL);
  });
  try {
    const result = await runArm("packet-tools", question, cfg(s.url));
    assert.equal(result.answer, "Denver, from the fresh context.");
    assert.equal(result.chains, 1);
    const fresh = s.bodies.at(-1)!.prompt;
    // The fresh context: the packet and its prefetched search, then the checkpoint call with the round it was on as a
    // gist. With package_info in the tool list, bringing that round whole would leave under 0.4 of the 6K window to
    // work in, so it's a gist like the rest (core's turn.test.ts covers the whole-round path).
    assert.match(fresh, /<\/packet>[\s\S]*<function=search_history>\n<parameter=query>\nWhere is my sister moving\?[\s\S]*<function=checkpoint>[\s\S]*search_history\(“sister moving”\) → [\s\S]*fresh context 1 of 5/);
  } finally {
    await s.close();
  }
});

test("llama.cpp: a round the model's own count says won't fit carries on fresh before the server sees it", async () => {
  // This tokenizer counts the search result as 5,000 tokens more, so the next round is over the window by count.
  const s = await fake((_, __, prompt) => llama(/<function=checkpoint>/.test(prompt) ? "Denver." : CALL), (text) => (text.includes("Exciting news for her!") ? 5000 : 0));
  try {
    const result = await runArm("bare", question, cfg(s.url));
    assert.equal(result.answer, "Denver.");
    assert.equal(result.chains, 1);
    assert.equal(s.bodies.length, 2);
    // The oversized round never reached the server: the fresh context has the call as a gist, not its result.
    assert.ok(s.bodies.every((b) => !b.prompt.includes("Exciting news for her!")));
    assert.match(s.bodies[1]!.prompt, /search_history\(“sister moving”\) → /);
  } finally {
    await s.close();
  }
});

test("Ollama: raw /api/generate with core's prompt text, no template, the app's sampling; a one-token call counts the prompt", async () => {
  const s = await fake((path, body, prompt) => {
    assert.equal(path, "/api/generate");
    const count = tokens(prompt);
    return { json: body.options.num_predict === 1 ? { response: "I", prompt_eval_count: count, eval_count: 1 } : { response: "Denver.", prompt_eval_count: count, eval_count: 2, done_reason: "stop" } };
  });
  try {
    const provider = localReader({ api: "ollama", url: s.url });
    const req = { model: "lfm3-1.7b", system: "Be brief.", messages: [{ role: "user", content: "Where?" }], maxTokens: 600 };
    const reply = await provider.call(req);
    assert.deepEqual(reply.content, [{ type: "text", text: "Denver." }]);
    assert.equal(reply.usage!.input_tokens, tokens(toLFM3(req)));
    const [count, gen] = s.bodies;
    for (const b of [count!, gen!]) {
      assert.equal(b.prompt, toLFM3(req));
      assert.equal(b.body.raw, true);
      assert.equal(b.body.model, "lfm3-beep");
      assert.equal(b.body.options.num_ctx, SERVER_CTX);
      assert.deepEqual([b.body.options.temperature, b.body.options.top_k, b.body.options.top_p, b.body.options.repeat_penalty, b.body.options.repeat_last_n], [0.1, 50, 1, 1.1, 64]);
      assert.deepEqual(b.body.options.stop, ["<|im_end|>"]);
    }
    assert.equal(count!.body.options.num_predict, 1);
    assert.equal(gen!.body.options.num_predict, Math.min(600, 6000 - tokens(toLFM3(req))));
    assert.equal(s.bodies.length, 2, "the count is reused, not asked again");
  } finally {
    await s.close();
  }
});

test("Ollama: a prompt counted past the window is core's ContextFullError, and a count that can't be the whole prompt is an error", async () => {
  let reported = SERVER_CTX;
  const s = await fake(() => ({ json: { response: "", prompt_eval_count: reported, eval_count: 1 } }));
  try {
    const llm = serverModel({ api: "ollama", url: s.url });
    const provider = localReader({ api: "ollama", url: s.url });
    await assert.rejects(provider.call({ model: "m", system: "x".repeat(40_000), messages: [{ role: "user", content: "hi" }], maxTokens: 600 }), ContextFullError);
    reported = 3;
    await assert.rejects(llm.items("y".repeat(4000)) as Promise<unknown>, /too few to be the whole prompt/);
  } finally {
    await s.close();
  }
});

test("LM Studio: /v1/completions with core's prompt text and usage for the counts; an overflow error is ContextFullError", async () => {
  let overflow = false;
  const s = await fake((path, body, prompt) => {
    assert.equal(path, "/v1/completions");
    if (overflow && body.max_tokens !== 1) return { status: 400, json: { error: "Trying to keep the first 9000 tokens when context the overflows. However, the model is loaded with context length of 8192" } };
    return { json: { choices: [{ text: body.max_tokens === 1 ? "I" : "Denver." }], usage: { prompt_tokens: tokens(prompt), completion_tokens: 2 } } };
  });
  try {
    const provider = localReader({ api: "lmstudio", url: s.url });
    const req = { model: "lfm3-1.7b", system: "Be brief.", messages: [{ role: "user", content: "Where?" }], maxTokens: 600 };
    assert.deepEqual((await provider.call(req)).content, [{ type: "text", text: "Denver." }]);
    const gen = s.bodies[1]!;
    assert.equal(gen.prompt, toLFM3(req));
    assert.equal(gen.body.model, "lfm3-beep");
    assert.deepEqual([gen.body.temperature, gen.body.top_k, gen.body.top_p, gen.body.repeat_penalty, gen.body.max_tokens], [0.1, 50, 1, 1.1, Math.min(600, 6000 - tokens(toLFM3(req)))]);
    overflow = true;
    await assert.rejects(provider.call({ ...req, messages: [{ role: "user", content: "Where now?" }] }), ContextFullError);
  } finally {
    await s.close();
  }
});

/** A port nothing listens on: connections to it are refused. */
async function freePort() {
  const srv = createServer();
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const { port } = srv.address() as { port: number };
  await new Promise((r) => srv.close(r));
  return port;
}
const ollamaAnswer = (_: string, body: Record<string, any>, prompt: string) => ({ json: { response: body.options.num_predict === 1 ? "I" : "Your sister is moving to Denver.", prompt_eval_count: tokens(prompt), eval_count: 2 } });
const evalOnce = (url: string, retry: Retry) =>
  runEval([question], { model: new EstimatingModel(false), reader: "lfm3-1.7b", profile, provider: localReader({ api: "ollama", url, retry }), arms: ["packet"], judgeModel: "claude-opus-5-5", concurrency: 1, judged: false });

test("a local server that's down is tried again with backoff, as the API client is, and the answer goes on once it's back", async () => {
  // As many tries as the API client's 10 retries, waits doubling from 1s to 15s (a server may be loading the model).
  assert.deepEqual({ retries: RETRY.retries, firstMs: RETRY.firstMs, maxMs: RETRY.maxMs }, { retries: 10, firstMs: 1000, maxMs: 15_000 });
  const port = await freePort();
  const waits: number[] = [];
  let up: ReturnType<typeof fake> | undefined;
  try {
    const [answer] = await evalOnce(`http://127.0.0.1:${port}`, {
      retries: 10,
      firstMs: 5,
      maxMs: 40,
      // Refused twice, then the server comes up.
      onRetry: (n, ms, err) => {
        assert.match(err.message, /Can't reach 127\.0\.0\.1:\d+: .*ECONNREFUSED.*Is the server running\?/);
        waits.push(ms);
        if (n === 2) up = fake(ollamaAnswer, undefined, port);
      },
    });
    assert.deepEqual(waits.slice(0, 2), [5, 10], "backoff doubles");
    assert.equal(answer!.error, undefined);
    assert.equal(answer!.outage, undefined);
    assert.equal(answer!.answer, "Your sister is moving to Denver.");
  } finally {
    await (await up)?.close();
  }
});

test("a local server that stays down, or keeps answering 5xx, is an outage: left out of accuracy and counted apart, like the API's", async () => {
  const retry = (seen: number[]): Retry => ({ retries: 3, firstMs: 1, maxMs: 4, onRetry: (n) => void seen.push(n) });
  const refused: number[] = [];
  const [down] = await evalOnce(`http://127.0.0.1:${await freePort()}`, retry(refused));
  assert.deepEqual(refused, [1, 2, 3]);
  assert.equal(down!.outage, true);
  assert.match(down!.error!, /Can't reach 127\.0\.0\.1:\d+: .*Is the server running\? \(tried 4 times\)/);

  // The count goes through and the answer fails, so the error comes up through core's "stopped" error, as its cause.
  const s = await fake((_, body, prompt) => (body.options.num_predict === 1 ? { json: { response: "I", prompt_eval_count: tokens(prompt), eval_count: 1 } } : { status: 503, json: { error: "loading model" } }));
  try {
    const busy: number[] = [];
    const [broken] = await evalOnce(s.url, retry(busy));
    assert.deepEqual(busy, [1, 2, 3]);
    assert.equal(broken!.outage, true);
    assert.match(broken!.error!, /LFM3 1\.7B stopped: .*answered 503[\s\S]*\(tried 4 times\)/);
    assert.equal(s.bodies.filter((b) => b.body.options.num_predict !== 1).length, 4, "the answer, tried 4 times");
  } finally {
    await s.close();
  }

  const [row] = summarize([down!, { ...down!, questionId: "q2", outage: undefined, error: "Error: lfm3-1.7b ran out of output tokens (600) before answering" }], ["packet"]);
  assert.equal(row!.outages, 1);
  assert.equal(row!.errors, 1, "a real failure still counts as wrong");
  assert.equal(row!.questions, 2);
});

test("the eval's model file is the app's, and the download script checks the same size and sha256", () => {
  const app = readFileSync(new URL("../../apps/web/src/local.ts", import.meta.url), "utf8");
  assert.ok(app.includes(`url: "${LFM3_GGUF.url}"`));
  assert.ok(app.includes(`bytes: ${LFM3_GGUF.bytes.toLocaleString("en-US").replaceAll(",", "_")}`));
  const script = readFileSync(new URL("../scripts/fetch-lfm3.sh", import.meta.url), "utf8");
  assert.ok(script.includes(LFM3_GGUF.url.replace(LFM3_GGUF.file, "$file")) && script.includes(`file=${LFM3_GGUF.file}`));
  assert.ok(script.includes(`sha=${LFM3_GGUF.sha256}`) && script.includes(`bytes=${LFM3_GGUF.bytes}`));
});
