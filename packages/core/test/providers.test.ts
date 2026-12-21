// The provider layer: Anthropic's request as it always was, and the OpenAI-compatible mapping both ways. Fake fetch only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { anthropicProvider, fromOpenAI, openAIProvider, PREFETCH_ID, PROFILES, profileFor, SEARCH_TOOL, shortId, toOpenAI, type ModelCall } from "../src/index.ts";

function fakeFetch(reply: unknown, status = 200) {
  const calls: { url: string; init: RequestInit }[] = [];
  const doFetch = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response(JSON.stringify(reply), { status });
  }) as unknown as typeof fetch;
  return { doFetch, calls };
}

const WEB = { type: "web_search_20260209", name: "web_search", max_uses: 5 };

test("the Anthropic provider sends the Messages API request the web chat always sent", async () => {
  const api = fakeFetch({ content: [{ type: "text", text: "hi" }], stop_reason: "end_turn" });
  const req: ModelCall = { model: "claude-sonnet-5-5", system: "sys", messages: [{ role: "user", content: "yo" }], tools: [SEARCH_TOOL, WEB], toolChoice: "none", maxTokens: 4000 };
  const reply = await anthropicProvider("k").call(req, api.doFetch);
  assert.equal(reply.content[0]!.text, "hi");
  const { url, init } = api.calls[0]!;
  assert.equal(url, "https://api.anthropic.com/v1/messages");
  assert.deepEqual(init.headers, { "content-type": "application/json", "x-api-key": "k", "anthropic-version": "2023-06-01", "anthropic-dangerous-direct-browser-access": "true" });
  assert.equal(
    init.body,
    JSON.stringify({ model: "claude-sonnet-5-5", max_tokens: 4000, system: [{ type: "text", text: "sys", cache_control: { type: "ephemeral" } }], messages: [{ role: "user", content: "yo" }], tools: [SEARCH_TOOL, WEB], tool_choice: { type: "none" } }),
  );
  await assert.rejects(anthropicProvider("bad").call(req, fakeFetch({ error: { message: "invalid x-api-key" } }, 401).doFetch), /invalid x-api-key/);
});

test("an OpenAI-compatible provider posts chat completions to its own base URL with a bearer key", async () => {
  const api = fakeFetch({ choices: [{ message: { role: "assistant", content: "hey" }, finish_reason: "stop" }], usage: { prompt_tokens: 12, completion_tokens: 3 } });
  const groq = openAIProvider({ name: "Groq", baseUrl: "https://api.groq.com/openai/v1/", key: "gsk" });
  const reply = await groq.call({ model: "openai/gpt-oss-120b", system: "sys", messages: [{ role: "user", content: "yo" }], maxTokens: 600 }, api.doFetch);
  assert.equal(api.calls[0]!.url, "https://api.groq.com/openai/v1/chat/completions");
  assert.deepEqual(api.calls[0]!.init.headers, { "content-type": "application/json", authorization: "Bearer gsk" });
  assert.deepEqual(JSON.parse(String(api.calls[0]!.init.body)), { model: "openai/gpt-oss-120b", max_tokens: 600, messages: [{ role: "system", content: "sys" }, { role: "user", content: "yo" }] });
  assert.deepEqual(reply, { content: [{ type: "text", text: "hey" }], stop_reason: "end_turn", usage: { input_tokens: 12, output_tokens: 3 } });
  assert.equal(groq.serverTools, false);
  assert.equal(groq.metered, false);
  // Errors in OpenAI's shape, Cloudflare's and Gemini's.
  for (const body of [{ error: { message: "bad key" } }, { errors: [{ message: "bad key" }] }, [{ error: { message: "bad key" } }]])
    await assert.rejects(groq.call({ model: "m", system: "", messages: [], maxTokens: 1 }, fakeFetch(body, 401).doFetch), /bad key/);
  await assert.rejects(groq.call({ model: "m", system: "", messages: [], maxTokens: 1 }, fakeFetch(null, 500).doFetch), /Groq error 500/);
});

test("on Mistral every call id is nine letters or digits, and a call and its result keep the same one", async () => {
  const req: ModelCall = {
    model: "mistral-large-latest",
    system: "sys",
    maxTokens: 600,
    messages: [
      { role: "user", content: "what did we say about paint?" },
      { role: "assistant", content: [{ type: "tool_use", id: PREFETCH_ID, name: "search_history", input: { query: "paint" } }, { type: "tool_use", id: "AbC123xyz", name: "search_history", input: { query: "kitchen" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: PREFETCH_ID, content: "sage green" }, { type: "tool_result", tool_use_id: "AbC123xyz", content: "nothing" }] },
    ],
  };
  const api = fakeFetch({ choices: [{ message: { role: "assistant", content: "Sage." }, finish_reason: "stop" }] });
  await openAIProvider({ name: "Mistral", baseUrl: "https://api.mistral.ai/v1", key: "k" }).call(req, api.doFetch);
  const sent = JSON.parse(String(api.calls[0]!.init.body)).messages;
  const callIds = sent[2].tool_calls.map((c: { id: string }) => c.id);
  assert.deepEqual(sent.slice(3).map((m: { tool_call_id: string }) => m.tool_call_id), callIds);
  assert.ok(callIds.every((id: string) => /^[a-zA-Z0-9]{9}$/.test(id)));
  // Mistral's own ids go back as they came; only ours change, the same way every time.
  assert.deepEqual(callIds, [shortId(PREFETCH_ID), "AbC123xyz"]);
  assert.notEqual(shortId("toolu_a"), shortId("toolu_b"));
  // Other servers get the ids as they are.
  assert.equal((toOpenAI(req).messages[2]!.tool_calls![0] as { id: string }).id, PREFETCH_ID);
});

test("tools, the packet's prefetched call and the model's own calls map to OpenAI's function calls and back", () => {
  const body = toOpenAI({
    model: "m",
    system: "sys",
    maxTokens: 100,
    toolChoice: "none",
    tools: [SEARCH_TOOL, WEB],
    messages: [
      { role: "user", content: "<packet>\nnotice\n</packet>" },
      { role: "user", content: "earlier" },
      { role: "assistant", content: "earlier reply" },
      { role: "user", content: "Does Biscuit hate the vacuum?" },
      // core's prompt.prefetch: an assistant tool_use, then a user tool_result.
      { role: "assistant", content: [{ type: "tool_use", id: PREFETCH_ID, name: "search_history", input: { query: "Biscuit vacuum" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: PREFETCH_ID, content: "2026/11/20: My dog Biscuit hates the vacuum." }] },
      // The model's own round: text and two calls, one of which failed, then a note on the same user message.
      { role: "assistant", content: [{ type: "text", text: "Checking." }, { type: "tool_use", id: "c1", name: "search_history", input: { query: "dog" } }, { type: "tool_use", id: "c2", name: "bash", input: { command: "ls" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "c1", content: "No matches." }, { type: "tool_result", tool_use_id: "c2", content: "denied", is_error: true }, { type: "text", text: "No more tool calls." }] },
    ],
  });
  assert.deepEqual(body.tools, [{ type: "function", function: { name: "search_history", description: SEARCH_TOOL.description, parameters: SEARCH_TOOL.input_schema } }]);
  assert.equal(body.tool_choice, "none");
  assert.deepEqual(body.messages, [
    { role: "system", content: "sys" },
    { role: "user", content: "<packet>\nnotice\n</packet>\n\nearlier" },
    { role: "assistant", content: "earlier reply" },
    { role: "user", content: "Does Biscuit hate the vacuum?" },
    { role: "assistant", content: null, tool_calls: [{ id: PREFETCH_ID, type: "function", function: { name: "search_history", arguments: '{"query":"Biscuit vacuum"}' } }] },
    { role: "tool", tool_call_id: PREFETCH_ID, content: "2026/11/20: My dog Biscuit hates the vacuum." },
    {
      role: "assistant",
      content: "Checking.",
      tool_calls: [
        { id: "c1", type: "function", function: { name: "search_history", arguments: '{"query":"dog"}' } },
        { id: "c2", type: "function", function: { name: "bash", arguments: '{"command":"ls"}' } },
      ],
    },
    { role: "tool", tool_call_id: "c1", content: "No matches." },
    { role: "tool", tool_call_id: "c2", content: "Error: denied" },
    { role: "user", content: "No more tool calls." },
  ]);
});

test("images go as data URLs; a PDF becomes a line saying it can't be read; only server tools and no tools mean no tools key", () => {
  const body = toOpenAI({
    model: "m",
    system: "s",
    maxTokens: 1,
    tools: [WEB],
    toolChoice: "none",
    messages: [{ role: "user", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: "AAA" } }, { type: "document", source: { type: "base64", media_type: "application/pdf", data: "BBB" }, title: "a.pdf" }, { type: "text", text: "what's this?" }] }],
  });
  assert.deepEqual(body.messages[1], {
    role: "user",
    content: [
      { type: "image_url", image_url: { url: "data:image/png;base64,AAA" } },
      { type: "text", text: "[A PDF, a.pdf, was attached, but this model can't read PDFs.]" },
      { type: "text", text: "what's this?" },
    ],
  });
  assert.equal("tools" in body, false);
  assert.equal("tool_choice" in body, false);
});

test("a reply's tool calls come back as tool_use blocks, whatever finish reason the server gives", () => {
  const reply = fromOpenAI({
    choices: [{ message: { content: null, tool_calls: [{ id: "x", type: "function", function: { name: "search_history", arguments: '{"query":"vacuum"}' } }, { id: "y", function: { name: "bash", arguments: { command: "ls" } } }] }, finish_reason: "stop" }],
  });
  assert.deepEqual(reply, {
    content: [
      { type: "tool_use", id: "x", name: "search_history", input: { query: "vacuum" } },
      // Some servers send the arguments as an object rather than JSON text.
      { type: "tool_use", id: "y", name: "bash", input: { command: "ls" } },
    ],
    stop_reason: "tool_use",
    usage: { input_tokens: 0, output_tokens: 0 },
  });
  assert.equal(fromOpenAI({ choices: [{ message: { content: "cut" }, finish_reason: "length" }] }).stop_reason, "max_tokens");
  assert.deepEqual(fromOpenAI(null).content, []);
});

test("arguments that aren't a JSON object come back marked with an error, never as an empty input", () => {
  const reply = fromOpenAI({ choices: [{ message: { tool_calls: [{ id: "a", function: { name: "bash", arguments: "{command: ls" } }, { id: "b", function: { name: "bash", arguments: '["ls"]' } }, { id: "c", function: { name: "bash", arguments: "" } }] } }] });
  const [bad, list, empty] = reply.content;
  assert.match(bad!.error!, /aren't valid JSON, so it didn't run: \{command: ls/);
  assert.match(list!.error!, /aren't a JSON object/);
  assert.equal(empty!.error, undefined);
  assert.deepEqual(empty!.input, {});
});

test("calls without an id get ones that stay unique across rounds", () => {
  const round = () => fromOpenAI({ choices: [{ message: { tool_calls: [{ function: { name: "search_history", arguments: '{"query":"a"}' } }, { function: { name: "search_history", arguments: '{"query":"b"}' } }] } }] }).content.map((b) => b.id);
  const ids = [...round(), ...round()];
  assert.equal(new Set(ids).size, 4);
});

test("OpenAI's own API gets max_completion_tokens; every other server keeps max_tokens", async () => {
  const reply = { choices: [{ message: { content: "ok" } }] };
  const req = { model: "m", system: "s", messages: [{ role: "user", content: "q" }], maxTokens: 600 };
  const openai = fakeFetch(reply);
  await openAIProvider({ name: "OpenAI", baseUrl: "https://api.openai.com/v1", key: "k" }).call(req, openai.doFetch);
  const sent = JSON.parse(String(openai.calls[0]!.init.body));
  assert.equal(sent.max_completion_tokens, 600);
  assert.equal("max_tokens" in sent, false);
  for (const baseUrl of ["https://api.groq.com/openai/v1", "https://api.openai.com.example.net/v1"]) {
    const other = fakeFetch(reply);
    await openAIProvider({ name: "x", baseUrl, key: "k" }).call(req, other.doFetch);
    const body = JSON.parse(String(other.calls[0]!.init.body));
    assert.equal(body.max_tokens, 600);
    assert.equal("max_completion_tokens" in body, false);
  }
});

test("Claude and big models get the claude profile; models of 4B or fewer get small-local", () => {
  assert.equal(profileFor("claude-haiku-5-5"), PROFILES.claude);
  assert.equal(profileFor("openai/gpt-oss-120b"), PROFILES.claude);
  assert.equal(profileFor("llama-3.1-8b-instant"), PROFILES.claude);
  assert.equal(profileFor("gemini-3.8-flash"), PROFILES.claude);
  assert.equal(profileFor("nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free"), PROFILES.claude);
  assert.equal(profileFor("liquid/lfm-3-1.7b:free"), PROFILES.smallLocal);
  assert.equal(profileFor("@cf/meta/llama-3.2-3b-instruct"), PROFILES.smallLocal);
});
