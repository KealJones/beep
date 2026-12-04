import assert from "node:assert/strict";
import { test } from "node:test";
import { localProvider, NO_ANSWER, openAIProvider, PREFETCH_ID, PROFILES, toolDefs, type LocalModel, migrateDays, newTurn } from "@beep/core";
import { dayLabel, sendTurn } from "../src/chat.ts";
import { DEFAULT_PERMISSIONS, type Spend } from "../src/permissions.ts";
import { presetById, PRESETS, profileOf, providerOf } from "../src/presets.ts";
import relay from "../relay/workers-ai.ts";
import { downloadLocal, LOCAL_MODELS, localStatus, type TildeLib } from "../src/local.ts";
import { TILDE } from "../src/tilde.ts";

const now = new Date(2026, 10, 26, 12);
const day = (d: number, user: string, assistant: string) => {
  const id = dayLabel(new Date(2026, 10, d, 12));
  return { id, turns: [{ role: "user" as const, content: user }, { role: "assistant" as const, content: assistant }] };
};
/** Days saved before the turn log, migrated, with a newer one whose exchange rides along raw after the break. */
const chat = (...days: ReturnType<typeof day>[]) => migrateDays([...days, day(22, "Nice weather today.", "Enjoy it.")]);

test("a turn on an OpenAI-compatible provider sends the packet's search as a function call and runs the model's own", async () => {
  const replies = [
    { choices: [{ message: { content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "search_history", arguments: '{"query":"kitchen paint"}' } }] }, finish_reason: "tool_calls" }] },
    { choices: [{ message: { content: "Still does, and the kitchen's going sage." }, finish_reason: "stop" }], usage: { prompt_tokens: 900, completion_tokens: 12 } },
  ];
  const sent: { url: string; body: Record<string, any> }[] = [];
  const fetch = (async (url: string, init: RequestInit) => {
    sent.push({ url, body: JSON.parse(String(init.body)) });
    return new Response(JSON.stringify(replies.shift()));
  }) as unknown as typeof globalThis.fetch;
  const history = chat(day(18, "Thinking about repainting the kitchen green.", "Sage green works well with wood."), day(20, "My dog Biscuit hates the vacuum.", "Poor Biscuit."));
  const spent: unknown[] = [];
  const result = await sendTurn(history, "Does Biscuit still hate the vacuum?", {
    apiKey: "",
    model: "openai/gpt-oss-120b",
    provider: openAIProvider({ name: "Groq", baseUrl: "https://api.groq.com/openai/v1", key: "gsk" }),
    now,
    fetch,
    // The block is the app's default (#49); this test is about the prefetched call's mapping, so it asks for tools.
    packetAs: "tools",
    // Web search set to ask: our own web tools are offered as they are (they ask when called), not Claude's stand-ins.
    permissions: { ...DEFAULT_PERMISSIONS, tools: { web_search: "ask", web_fetch: "ask" }, capPerHour: Infinity },
    spend: { log: [], record: (s) => spent.push(s) },
  });

  assert.equal(sent.length, 2);
  assert.equal(sent[0]!.url, "https://api.groq.com/openai/v1/chat/completions");
  const first = sent[0]!.body;
  assert.equal(first.model, "openai/gpt-oss-120b");
  assert.equal(first.max_tokens, PROFILES.claude.answerTokens);
  assert.equal(first.messages[0].role, "system");
  // #47's systemPrompt describes the tools this provider gets: web search and fetch are ours here, with no Anthropic sandbox.
  assert.match(first.messages[0].content, /a search of all your past chats, and web search and fetch\./);
  assert.doesNotMatch(first.messages[0].content, /sandbox|can't search the web/);
  // The packet, then the chat's last reply (riding along raw after the break), then the message.
  assert.equal(first.messages.length, 6);
  assert.match(first.messages[1].content, /^<packet>[\s\S]*already ran tool calls[\s\S]*<\/packet>$/);
  assert.deepEqual(first.messages.slice(2, 4).map((m: { content: string }) => m.content), ["Enjoy it.", "Does Biscuit still hate the vacuum?"]);
  assert.deepEqual(first.tools.map((t: { function: { name: string } }) => t.function.name), toolDefs("").map((d) => d.name));
  assert.ok(first.tools.every((t: { type: string; function: { parameters?: unknown } }) => t.type === "function" && t.function.parameters));
  // The packet's lookup arrives as a real call and its result, after the message.
  assert.deepEqual(first.messages.at(-2), { role: "assistant", content: null, tool_calls: [{ id: PREFETCH_ID, type: "function", function: { name: "search_history", arguments: JSON.stringify({ query: "Does Biscuit still hate the vacuum?" }) } }] });
  assert.equal(first.messages.at(-1).role, "tool");
  assert.equal(first.messages.at(-1).tool_call_id, PREFETCH_ID);
  assert.match(first.messages.at(-1).content, /Biscuit hates the vacuum/);
  // The model's own call ran, and went back as a tool message.
  const second = sent[1]!.body;
  assert.deepEqual(second.messages.at(-2), { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "search_history", arguments: '{"query":"kitchen paint"}' } }] });
  assert.equal(second.messages.at(-1).tool_call_id, "c1");
  assert.match(second.messages.at(-1).content, /Sage green/);
  assert.deepEqual(result.steps.map((s) => [s.tool, s.input]), [["search_history", { query: "kitchen paint" }]]);
  assert.equal(result.answer, "Still does, and the kitchen's going sage.");
  // Unknown prices: nothing metered, nothing counted toward the cap.
  assert.deepEqual(result.calls, []);
  assert.deepEqual(spent, []);
});

/** A fake chat-completions server that answers with each reply in turn and keeps what it was sent. */
function fakeServer(replies: unknown[]) {
  const sent: Record<string, any>[] = [];
  const fetch = (async (_url: string, init: RequestInit) => {
    sent.push(JSON.parse(String(init.body)));
    return new Response(JSON.stringify(replies.shift()));
  }) as unknown as typeof globalThis.fetch;
  return { fetch, sent };
}
const toolReply = (name: string, args: unknown) => ({ choices: [{ message: { content: null, tool_calls: [{ id: "c1", type: "function", function: { name, arguments: args } }] }, finish_reason: "tool_calls" }] });
const textReply = (text: string) => ({ choices: [{ message: { content: text }, finish_reason: "stop" }] });
const groq = openAIProvider({ name: "Groq", baseUrl: "https://api.groq.com/openai/v1", key: "gsk" });

test("the spending cap stops Claude but not a provider that isn't metered", async () => {
  const over = { log: [{ at: Date.now(), usd: 6 }] as Spend[], record: () => {} };
  const permissions = { ...DEFAULT_PERMISSIONS, capPerHour: 5 };
  const server = fakeServer([textReply("free and fine")]);
  const result = await sendTurn([], "hi", { apiKey: "", model: "openai/gpt-oss-120b", provider: groq, now, fetch: server.fetch, permissions, spend: over });
  assert.equal(result.answer, "free and fine");
  await assert.rejects(sendTurn([], "hi", { apiKey: "k", model: "claude-haiku-5-5", now, fetch: fakeServer([]).fetch, permissions, spend: over }), /spending cap of \$5/);
});

test("a call to a tool that wasn't offered, like a web stand-in on a provider without web tools, is refused unasked", async () => {
  const asks: unknown[] = [];
  const server = fakeServer([toolReply("ask_web_search", '{"query":"weather"}'), textReply("ok")]);
  const result = await sendTurn([], "weather?", {
    apiKey: "", model: "openai/gpt-oss-120b", provider: groq, now, fetch: server.fetch,
    permissions: { ...DEFAULT_PERMISSIONS, tools: { web_search: "ask" }, capPerHour: Infinity },
    approve: async (a) => (asks.push(a), true),
  });
  assert.deepEqual(asks, []);
  assert.deepEqual(server.sent[1]!.messages.at(-1), { role: "tool", tool_call_id: "c1", content: "Error: There's no tool named ask_web_search here." });
  assert.equal(result.steps[0]!.isError, true);
});

test("a call whose arguments can't be read comes back as an error and doesn't run", async () => {
  const server = fakeServer([toolReply("search_history", "{query: vacuum"), textReply("ok")]);
  const history = chat(day(20, "My dog Biscuit hates the vacuum.", "Poor Biscuit."));
  const result = await sendTurn(history, "and the vacuum?", { apiKey: "", model: "openai/gpt-oss-120b", provider: groq, now, fetch: server.fetch });
  const back = server.sent[1]!.messages.at(-1);
  assert.equal(back.tool_call_id, "c1");
  assert.match(back.content, /^Error: The call's arguments aren't valid JSON, so it didn't run/);
  assert.doesNotMatch(back.content, /Biscuit/);
  assert.equal(result.steps[0]!.isError, true);
});

test("the profile in the turn options sets the packet and the answer length", async () => {
  const sent: Record<string, any>[] = [];
  const fetch = (async (_url: string, init: RequestInit) => {
    sent.push(JSON.parse(String(init.body)));
    return new Response(JSON.stringify({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }] }));
  }) as unknown as typeof globalThis.fetch;
  // Eight turns in the last few minutes: the live session.
  const history = Array.from({ length: 8 }, (_, i) => newTurn(i % 2 ? "assistant" : "user", `turn ${i}`, new Date(now.getTime() - (8 - i) * 60_000)));
  const result = await sendTurn(history, "and?", { apiKey: "", model: "liquid/lfm-3-1.7b:free", provider: openAIProvider({ name: "OpenRouter", baseUrl: "https://openrouter.ai/api/v1", key: "k" }), profile: PROFILES.smallLocal, now, fetch });
  assert.equal(sent[0]!.max_tokens, PROFILES.smallLocal.answerTokens);
  assert.equal(result.rawTurns, PROFILES.smallLocal.rawTurns);
});

test("a turn on the on-device model sends the packet's search as an LFM3 tool call and runs the model's own", async () => {
  const replies = ["<tool_call>\n<function=search_history>\n<parameter=query>\nkitchen paint\n</parameter>\n</function>\n</tool_call>", "Still does, and the kitchen's going sage."];
  const prompts: string[] = [];
  const maxTokens: number[] = [];
  // A fake Tilde: no model, no GPU.
  const llm: LocalModel = { model: { ctx: 6000 }, items: (p) => p.split(/\s+/), generate: async (p, o) => (prompts.push(p), maxTokens.push(o.maxTokens), replies.shift() ?? "") };
  const history = chat(day(18, "Thinking about repainting the kitchen green.", "Sage green works well with wood."), day(20, "My dog Biscuit hates the vacuum.", "Poor Biscuit."));
  const profile = profileOf("auto", presetById("local").models[0]!);
  assert.equal(profile, PROFILES.smallLocal);
  const result = await sendTurn(history, "Does Biscuit still hate the vacuum?", { apiKey: "", model: "lfm3-1.7b", provider: localProvider("LFM3 1.7B", async () => llm), profile, now, permissions: { ...DEFAULT_PERMISSIONS, capPerHour: Infinity }, packetAs: "tools" });

  assert.equal(prompts.length, 2);
  // #47's system prompt for the tools this provider gets, web search included (block is the default since #49; this checks the call mapping).
  assert.ok(prompts[0]!.startsWith("<|startoftext|><|im_start|>system\nYou are a helpful assistant"));
  assert.match(prompts[0]!, /<tools>\n\{"name": "bash"[\s\S]*\{"name": "search_history"[\s\S]*<\/tools>/);
  assert.match(prompts[0]!, /\{"name": "web_search"[\s\S]*\{"name": "web_fetch"/);
  // The packet's lookup as a real call and its response, right after the message.
  assert.match(prompts[0]!, /Does Biscuit still hate the vacuum\?<\|im_end\|>\n<\|im_start\|>assistant\n<think><\/think><tool_call>\n<function=search_history>\n<parameter=query>\n[^\n]+\n<\/parameter>\n<\/function>\n<\/tool_call><\|im_end\|>\n<\|im_start\|>tool\n<tool_response>\n[\s\S]*Biscuit hates the vacuum[\s\S]*<\/tool_response><\|im_end\|>\n<\|im_start\|>assistant\n<think><\/think>$/);
  // The second round starts with the first's whole prompt, so Tilde reads only what's new.
  assert.ok(prompts[1]!.startsWith(prompts[0]!));
  assert.match(prompts[1]!, /<tool_response>\n[\s\S]*Sage green[\s\S]*<\/tool_response><\|im_end\|>\n<\|im_start\|>assistant\n<think><\/think>$/);
  assert.deepEqual(maxTokens, [PROFILES.smallLocal.answerTokens, PROFILES.smallLocal.answerTokens]);
  assert.deepEqual(result.steps.map((s) => [s.tool, s.input]), [["search_history", { query: "kitchen paint" }]]);
  assert.equal(result.answer, "Still does, and the kitchen's going sage.");
  // The chat's last reply rides along raw after the break.
  assert.equal(result.rawTurns, 1);
  assert.deepEqual(result.calls, []);
});

test("an on-device turn whose forced last round only calls a tool ends with a plain answer, not an error", async () => {
  const call = "<tool_call>\n<function=search_history>\n<parameter=query>\nmore\n</parameter>\n</function>\n</tool_call>";
  // Empty after the packet's results, then tools off: a call, and a call again without the <tools> block.
  const replies = ["", call, call];
  const prompts: string[] = [];
  const llm: LocalModel = { model: { ctx: 6000 }, items: (p) => p.split(/\s+/), generate: async (p) => (prompts.push(p), replies.shift() ?? "") };
  const history = chat(day(18, "Thinking about repainting the kitchen green.", "Sage green works well with wood."));
  const result = await sendTurn(history, "What color was the kitchen going to be?", { apiKey: "", model: "lfm3-1.7b", provider: localProvider("LFM3 1.7B", async () => llm), profile: PROFILES.smallLocal, now, permissions: { ...DEFAULT_PERMISSIONS, capPerHour: Infinity } });
  assert.equal(prompts.length, 3);
  assert.match(prompts[1]!, /No more tool calls this turn/);
  assert.equal(result.answer, NO_ANSWER("LFM3 1.7B"));
});

test("presets: Claude stays the default, keys go to each preset's own URL, and Auto picks the profile by model", () => {
  assert.equal(presetById(null).id, "anthropic");
  assert.equal(presetById("nope").id, "anthropic");
  for (const p of PRESETS) assert.ok(!/web search/i.test(p.note), `${p.id} no longer says web search is Claude-only`);
  assert.equal(providerOf(presetById("anthropic"), "k", "").serverTools, true);
  const groq = providerOf(presetById("groq"), "k", presetById("groq").baseUrl);
  assert.equal(groq.name, "Groq");
  assert.equal(groq.serverTools, false);
  const local = presetById("local");
  assert.equal(local.kind, "local");
  assert.equal(local.name, "On this device (LFM3)");
  assert.equal(profileOf("auto", local.models[0]!), PROFILES.smallLocal);
  // Making the provider loads nothing; only a call does.
  const lfm = providerOf(local, "", "", local.models[0]!);
  assert.equal(lfm.name, "LFM3 1.7B");
  assert.equal(lfm.serverTools, false);
  assert.equal(lfm.metered, false);
  // The model file is pinned to a revision, so a re-upload can't mix two files under one cache key.
  assert.match(LOCAL_MODELS[0]!.url, /^https:\/\/huggingface\.co\/LiquidAI\/LFM3-1\.7B-GGUF\/resolve\/[0-9a-f]{40}\/LFM3-1\.7B-QAD-Q4_0\.gguf$/);
  assert.match(TILDE, /\/tilde@[0-9a-f]{40}\//);
  assert.equal(profileOf("auto", "liquid/lfm-3-1.7b:free"), PROFILES.smallLocal);
  assert.equal(profileOf("auto", "claude-opus-5-5"), PROFILES.claude);
  assert.equal(profileOf("claude", "liquid/lfm-3-1.7b:free"), PROFILES.claude);
  assert.equal(profileOf("small-local", "claude-opus-5-5"), PROFILES.smallLocal);
});

test("the Workers AI relay passes chat completions through with CORS, and nothing else", async () => {
  const path = "/client/v4/accounts/0123456789abcdef0123456789abcdef/ai/v1/chat/completions";
  const seen: { url: string; init: RequestInit }[] = [];
  const doFetch = (async (url: string, init: RequestInit) => {
    seen.push({ url, init });
    return new Response('{"choices":[]}', { status: 200, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
  const pre = await relay.fetch(new Request(`https://r.example${path}`, { method: "OPTIONS" }), undefined, undefined, doFetch);
  assert.equal(pre.status, 204);
  assert.equal(pre.headers.get("access-control-allow-origin"), "*");
  const res = await relay.fetch(new Request(`https://r.example${path}`, { method: "POST", headers: { authorization: "Bearer t" }, body: '{"model":"m"}' }), undefined, undefined, doFetch);
  assert.equal(res.status, 200);
  assert.equal(await res.text(), '{"choices":[]}');
  assert.equal(seen[0]!.url, `https://api.cloudflare.com${path}`);
  assert.equal((seen[0]!.init.headers as Record<string, string>).authorization, "Bearer t");
  assert.equal(seen[0]!.init.body, '{"model":"m"}');
  const other = await relay.fetch(new Request("https://r.example/client/v4/user/tokens/verify", { method: "POST" }), undefined, undefined, doFetch);
  assert.equal(other.status, 404);
  assert.equal(seen.length, 1);
});

test("without WebGPU the on-device model says so, and nothing loads", async () => {
  const lfm = providerOf(presetById("local"), "", "", "lfm3-1.7b");
  await assert.rejects(lfm.call({ model: "lfm3-1.7b", system: "s", messages: [{ role: "user", content: "hi" }], maxTokens: 600 }), /no WebGPU, so the model can't run here/);
});

/** A fake of Tilde's cache functions over one in-memory file: `serverSize` is what the server says, `writes` what lands. */
// Tilde's cache layout: 16 MB pieces, then the size record, written last when every piece is there.
function fakeCache(serverSize: number, writes = serverSize) {
  const PIECE = 16 << 20;
  const entries = new Map<string, string>();
  const removed: string[] = [];
  const matched: string[] = [];
  const prefix = (url: string) => `https://tilde.cache/${encodeURIComponent(url)}/`;
  const cache = {
    keys: async () => [...entries.keys()].map((url) => ({ url })),
    match: async (url: string) => (matched.push(url), entries.has(url) ? new Response(entries.get(url)) : undefined),
  } as unknown as Cache;
  const t = {
    httpSource: () => ({ size: 0, async read() { this.size = serverSize; return new Uint8Array(1); } }),
    cacheFile: async (url: string, o: { size: number; onProgress: (d: number, t: number) => void }) => {
      for (let i = 0; i * PIECE < writes; i++) entries.set(`${prefix(url)}${PIECE}/${i}`, "");
      if (writes === o.size) entries.set(prefix(url) + "size", String(o.size));
      o.onProgress(writes, o.size);
    },
    removeCachedFile: async (url: string) => {
      removed.push(url);
      for (const k of [...entries.keys()]) if (k.startsWith(prefix(url))) entries.delete(k);
    },
  } as unknown as TildeLib;
  return { t, cache, removed, matched };
}

test("the download checks the file's size before and after, and deletes a file that came out wrong", async () => {
  const g = globalThis as { navigator?: unknown };
  const had = Object.getOwnPropertyDescriptor(g, "navigator");
  Object.defineProperty(g, "navigator", { value: { gpu: {} }, configurable: true });
  try {
    const m = LOCAL_MODELS[0]!;
    const ok = fakeCache(m.bytes);
    await downloadLocal(m, () => {}, undefined, ok.t, ok.cache);
    assert.deepEqual(await localStatus(m, ok.cache), { stored: m.bytes, complete: true });
    // Only the size record is read: on iPhone Safari a match reads a 16 MB piece into the page.
    assert.ok(ok.matched.length && ok.matched.every((u) => u.endsWith("/size")));
    // The server says another size: nothing downloads.
    const moved = fakeCache(m.bytes + 1);
    await assert.rejects(downloadLocal(m, () => {}, undefined, moved.t, moved.cache), /server's copy of LFM3 1\.7B is 1049615681 bytes, not the 1049615680 expected/);
    assert.deepEqual(await localStatus(m, moved.cache), { stored: 0, complete: false });
    // It finished short: deleted, and not counted as downloaded.
    const short = fakeCache(m.bytes, m.bytes - 16);
    await assert.rejects(downloadLocal(m, () => {}, undefined, short.t, short.cache), /didn't come out at 1049615680 bytes, so it was deleted/);
    assert.deepEqual(short.removed, [m.url]);
    assert.equal((await localStatus(m, short.cache)).complete, false);
  } finally {
    if (had) Object.defineProperty(g, "navigator", had);
    else delete g.navigator;
  }
});

test("on a provider without Anthropic's server tools, web_search and web_fetch run here through Squiggle's relay, asking as the settings say", async () => {
  const call = (id: string, name: string, args: object) => ({ choices: [{ message: { content: null, tool_calls: [{ id, type: "function", function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: "tool_calls" }] });
  const replies = [
    call("c1", "web_search", { query: "beep app" }),
    call("c2", "web_fetch", { url: "blocks-browsers.com/page" }),
    call("c3", "web_fetch", { url: "https://blocks-browsers.com/other" }),
    { choices: [{ message: { content: "Found it." }, finish_reason: "stop" }] },
  ];
  const sent: Record<string, any>[] = [];
  const relayed: string[] = [];
  const fetch = (async (url: string, init: RequestInit = {}) => {
    if (url.includes("/chat/completions")) return sent.push(JSON.parse(String(init.body))), new Response(JSON.stringify(replies.shift()));
    relayed.push(url);
    if (url.includes("/api/search?")) return new Response(JSON.stringify({ results: [{ title: "Beep", url: "https://kealjones.com/beep", snippet: "A chat." }, { title: "Spam", url: "https://bad.com/x", snippet: "" }], source: "duckduckgo" }));
    if (url.includes("/api/fetch?")) return new Response("Plain page text.", { headers: { "content-type": "text/plain", "x-upstream-status": "200" } });
    throw new TypeError("Failed to fetch"); // The site refuses a browser page (CORS).
  }) as unknown as typeof globalThis.fetch;
  const asks: string[] = [];
  const result = await sendTurn(chat(), "Look up beep", {
    apiKey: "", model: "openai/gpt-oss-120b", now, fetch,
    provider: openAIProvider({ name: "Groq", baseUrl: "https://api.groq.com/openai/v1", key: "gsk" }),
    permissions: { ...DEFAULT_PERMISSIONS, tools: { web_search: "ask", web_fetch: "ask" }, sites: { "bad.com": "deny" }, capPerHour: Infinity },
    approve: async (ask) => (asks.push(ask.label), true),
  });
  assert.equal(result.answer, "Found it.");
  // One ask for the search, one for the site: the second page there doesn't ask again.
  assert.deepEqual(asks, ["Search the web?", "Read blocks-browsers.com?"]);
  assert.ok(relayed[0]!.startsWith("https://squiggle-relay.kealjones.workers.dev/api/search?q=beep%20app"));
  const results = sent.map((b) => b.messages.at(-1)).filter((m) => m.role === "tool").map((m) => String(m.content));
  assert.match(results[0]!, /1\. Beep\n {3}https:\/\/kealjones\.com\/beep\n {3}A chat\./);
  assert.doesNotMatch(results[0]!, /bad\.com/);
  assert.match(results[1]!, /^https:\/\/blocks-browsers\.com\/page\n\nPlain page text\./);
  assert.ok(relayed.includes(`https://squiggle-relay.kealjones.workers.dev/api/fetch?url=${encodeURIComponent("https://blocks-browsers.com/page")}`));
});
