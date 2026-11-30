// The in-browser provider: LFM3's chat template, its tool calls both ways, and the errors. A fake Tilde, no GPU.
import { test } from "node:test";
import assert from "node:assert/strict";
import { fromLFM3, localProvider, PREFETCH_ID, SEARCH_TOOL, toLFM3, type LocalModel, type ModelCall } from "../src/index.ts";

/** A fake Tilde: one token per character, replies from a list, and every call it got. */
function fakeTilde(replies: string[], ctx = 6000) {
  const calls: { prompt: string; o: Parameters<LocalModel["generate"]>[1] }[] = [];
  const llm: LocalModel = {
    model: { ctx },
    items: (prompt) => [...prompt],
    async generate(prompt, o) {
      calls.push({ prompt, o });
      const text = replies.shift() ?? "";
      for (const ch of text.slice(0, o.maxTokens)) o.onToken?.(ch);
      return text.slice(0, o.maxTokens);
    },
  };
  return { llm, calls };
}

const BASH = { name: "bash", description: "Run a command", input_schema: { type: "object", properties: { command: { type: "string" }, timeout: { type: "number" } }, required: ["command"] } };

test("a plain chat renders as LFM3's ChatML, with thinking off", () => {
  const prompt = toLFM3({ model: "lfm3-1.7b", system: "Be brief.", maxTokens: 600, messages: [{ role: "user", content: "hi" }, { role: "assistant", content: "hey" }, { role: "user", content: "how are you?" }] });
  assert.equal(
    prompt,
    "<|startoftext|><|im_start|>system\nBe brief.<|im_end|>\n" +
      "<|im_start|>user\nhi<|im_end|>\n" +
      "<|im_start|>assistant\n<think></think>hey<|im_end|>\n" +
      "<|im_start|>user\nhow are you?<|im_end|>\n" +
      "<|im_start|>assistant\n<think></think>",
  );
});

test("tools go in the system prompt, and the packet's prefetched search is a real call and response", () => {
  const req: ModelCall = {
    model: "lfm3-1.7b",
    system: "sys",
    maxTokens: 600,
    tools: [SEARCH_TOOL, BASH, { type: "web_search_20260209", name: "web_search" }],
    messages: [
      { role: "user", content: "<packet>\nnotes\n</packet>" },
      { role: "user", content: "Does Biscuit still hate the vacuum?" },
      { role: "assistant", content: [{ type: "tool_use", id: PREFETCH_ID, name: "search_history", input: { query: "Biscuit vacuum" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: PREFETCH_ID, content: "2026/11/20: My dog Biscuit hates the vacuum." }] },
    ],
  };
  const prompt = toLFM3(req);
  // The schema in the template's tojson spacing; Anthropic's server tools aren't offered.
  assert.ok(prompt.startsWith(
    '<|startoftext|><|im_start|>system\nsys\n\n<tools>\n{"name": "search_history", "description": "Search all past chats with the user. Returns the best-matching passages with their dates.", "parameters": {"type": "object", "properties": {"query": {"type": "string", "description": "What to look for"}}, "required": ["query"]}}\n{"name": "bash", ',
  ));
  assert.ok(!prompt.includes("web_search"));
  assert.ok(prompt.endsWith(
    "<|im_start|>user\n<packet>\nnotes\n</packet>\n\nDoes Biscuit still hate the vacuum?<|im_end|>\n" +
      "<|im_start|>assistant\n<think></think><tool_call>\n<function=search_history>\n<parameter=query>\nBiscuit vacuum\n</parameter>\n</function>\n</tool_call><|im_end|>\n" +
      "<|im_start|>tool\n<tool_response>\n2026/11/20: My dog Biscuit hates the vacuum.\n</tool_response><|im_end|>\n" +
      "<|im_start|>assistant\n<think></think>",
  ));
});

test("a turn with two calls in one reply renders exactly as LFM3's own chat template does", () => {
  // Expected text from rendering chat_template.jinja (LiquidAI/LFM3-1.7B) with Jinja on toOpenAI's messages,
  // enable_thinking false, on 2026-11-30.
  const prompt = toLFM3({
    model: "lfm3-1.7b",
    system: "Be brief.\nToday is Monday.",
    maxTokens: 600,
    tools: [{ ...BASH, description: "Run a command — ünïcode" }, SEARCH_TOOL],
    messages: [
      { role: "user", content: "<packet>\nnotes\n</packet>" },
      { role: "user", content: "hi" },
      { role: "assistant", content: "hey" },
      { role: "user", content: "list files" },
      { role: "assistant", content: [{ type: "text", text: "Sure. " }, { type: "tool_use", id: "t1", name: "bash", input: { command: "ls -la", timeout: 5 } }, { type: "tool_use", id: "t2", name: "search_history", input: { query: "files" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "a.txt\nb.txt" }, { type: "tool_result", tool_use_id: "t2", content: "nothing" }] },
      { role: "assistant", content: [{ type: "tool_use", id: PREFETCH_ID, name: "search_history", input: { query: "files" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: PREFETCH_ID, content: "No matches." }] },
    ],
  });
  assert.equal(prompt, GOLDEN);
});

test("errors in tool results, images and PDFs come through as text", () => {
  const prompt = toLFM3({
    model: "lfm3-1.7b",
    system: "sys",
    maxTokens: 600,
    messages: [
      { role: "user", content: [{ type: "image", source: { media_type: "image/png", data: "AAAA" } }, { type: "document", title: "a.pdf", source: {} }, { type: "text", text: "what's this?" }] },
      { role: "assistant", content: [{ type: "text", text: "Let me look. " }, { type: "tool_use", id: "t1", name: "bash", input: { command: "ls", timeout: 5 } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "nope", is_error: true }] },
    ],
  });
  assert.match(prompt, /<\|im_start\|>user\n\[An image was attached, but this model can't see images\.\]\n\n\[A PDF, a\.pdf, was attached, but this model can't read PDFs\.\]\n\nwhat's this\?<\|im_end\|>/);
  assert.ok(!prompt.includes("AAAA"));
  assert.match(prompt, /<think><\/think>Let me look\. <tool_call>\n<function=bash>\n<parameter=command>\nls\n<\/parameter>\n<parameter=timeout>\n5\n<\/parameter>\n<\/function>\n<\/tool_call><\|im_end\|>/);
  assert.match(prompt, /<tool_response>\nError: nope\n<\/tool_response>/);
});

test("LFM3's XML tool calls come back as tool_use blocks, typed by the tool's schema", () => {
  const reply = fromLFM3(
    "Checking.\n<tool_call>\n<function=bash>\n<parameter=command>\necho 'a\nb'\n</parameter>\n<parameter=timeout>\n30\n</parameter>\n</function>\n</tool_call>\n\n<tool_call>\n<function=search_history>\n<parameter=query>\n42\n</parameter>\n</function>\n</tool_call>",
    [BASH, SEARCH_TOOL],
  );
  assert.equal(reply.stop_reason, "tool_use");
  assert.deepEqual(reply.content[0], { type: "text", text: "Checking." });
  assert.deepEqual(reply.content.slice(1).map((b) => [b.type, b.name, b.input]), [
    ["tool_use", "bash", { command: "echo 'a\nb'", timeout: 30 }],
    ["tool_use", "search_history", { query: "42" }],
  ]);
  const ids = reply.content.slice(1).map((b) => b.id!);
  assert.match(ids[0]!, /^toolu_local_/);
  assert.notEqual(ids[0], ids[1]);
  // A plain answer, one cut off mid-call, and stray thinking.
  assert.deepEqual(fromLFM3("Hi there."), { content: [{ type: "text", text: "Hi there." }], stop_reason: "end_turn" });
  assert.deepEqual(fromLFM3("Sure.\n<tool_call>\n<function=bash>\n<parameter=comm", [BASH], true), { content: [{ type: "text", text: "Sure." }], stop_reason: "max_tokens" });
  assert.deepEqual(fromLFM3("hmm, they said hi</think>\n\nHey!").content, [{ type: "text", text: "Hey!" }]);
});

test("the provider runs a turn on the loaded model, one call at a time", async () => {
  const { llm, calls } = fakeTilde(["<tool_call>\n<function=search_history>\n<parameter=query>\nkitchen\n</parameter>\n</function>\n</tool_call>", "It's sage."]);
  let loads = 0;
  const local = localProvider("LFM3 1.7B", async () => (loads++, llm));
  assert.equal(local.serverTools, false);
  assert.equal(local.metered, false);
  const req: ModelCall = { model: "lfm3-1.7b", system: "sys", messages: [{ role: "user", content: "paint?" }], tools: [SEARCH_TOOL], maxTokens: 600 };
  const [a, b] = await Promise.all([local.call(req), local.call(req)]);
  assert.equal(loads, 2);
  assert.equal(a.stop_reason, "tool_use");
  assert.deepEqual(a.content[0]!.input, { query: "kitchen" });
  assert.deepEqual(b, { content: [{ type: "text", text: "It's sage." }], stop_reason: "end_turn", usage: { input_tokens: calls[1]!.prompt.length, output_tokens: 10 } });
  const o = calls[0]!.o;
  assert.equal(o.maxTokens, 600);
  assert.equal(o.snapshotAt, calls[0]!.prompt.length - 1);
  assert.deepEqual(o.stop, []);
});

test("with tools off it stops at a call and drops it", async () => {
  const { llm, calls } = fakeTilde(["Done, it's sage.<tool_call>"]);
  const reply = await localProvider("LFM3 1.7B", async () => llm).call({ model: "lfm3-1.7b", system: "sys", messages: [{ role: "user", content: "paint?" }], tools: [SEARCH_TOOL], toolChoice: "none", maxTokens: 600 });
  assert.deepEqual(calls[0]!.o.stop, ["<tool_call>"]);
  // The tools stay in the prompt, since earlier calls need them.
  assert.match(calls[0]!.prompt, /<tools>/);
  assert.deepEqual(reply.content, [{ type: "text", text: "Done, it's sage." }]);
  assert.equal(reply.stop_reason, "end_turn");
});

test("the provider's errors: a prompt over the window, a load that fails, a model that fails, a stop", async () => {
  const req: ModelCall = { model: "lfm3-1.7b", system: "sys", messages: [{ role: "user", content: "x".repeat(200) }], maxTokens: 600 };
  // The answer gets what room is left; with none, it says so before running anything.
  const small = fakeTilde(["ok"], 400);
  await localProvider("LFM3 1.7B", async () => small.llm).call(req);
  assert.equal(small.calls[0]!.o.maxTokens, 400 - small.calls[0]!.prompt.length);
  const tiny = fakeTilde([], 100);
  await assert.rejects(localProvider("LFM3 1.7B", async () => tiny.llm).call(req), /needs \d+ tokens, more than LFM3 1\.7B's 100\. Pick the Small profile/);
  assert.equal(tiny.calls.length, 0);
  await assert.rejects(localProvider("LFM3 1.7B", async () => { throw new Error("Download LFM3 1.7B in Settings first."); }).call(req), /Download LFM3 1\.7B in Settings first/);
  const lost: LocalModel = { model: { ctx: 6000 }, items: (p) => [...p], generate: async () => { throw new Error("GPU lost: device was lost"); } };
  await assert.rejects(localProvider("LFM3 1.7B", async () => lost).call(req), /^Error: LFM3 1\.7B stopped: GPU lost: device was lost$/);
  // A stop mid-reply: Tilde returns what it had, and the call still throws, so history is left as it was.
  const stop = new AbortController();
  const stopped: LocalModel = { model: { ctx: 6000 }, items: (p) => [...p], generate: async () => (stop.abort(), "half an ans") };
  await assert.rejects(localProvider("LFM3 1.7B", async () => stopped).call({ ...req, signal: stop.signal }), { name: "AbortError" });
  // A failed call doesn't block the next one.
  const after = fakeTilde(["fine"]);
  const p = localProvider("LFM3 1.7B", async () => after.llm);
  after.llm.generate = async () => { throw new Error("boom"); };
  await assert.rejects(p.call(req), /boom/);
  after.llm.generate = async () => "fine";
  assert.equal((await p.call(req)).content[0]!.text, "fine");
});

const GOLDEN = "<|startoftext|><|im_start|>system\nBe brief.\nToday is Monday.\n\n<tools>\n{\"name\": \"bash\", \"description\": \"Run a command — ünïcode\", \"parameters\": {\"type\": \"object\", \"properties\": {\"command\": {\"type\": \"string\"}, \"timeout\": {\"type\": \"number\"}}, \"required\": [\"command\"]}}\n{\"name\": \"search_history\", \"description\": \"Search all past chats with the user. Returns the best-matching passages with their dates.\", \"parameters\": {\"type\": \"object\", \"properties\": {\"query\": {\"type\": \"string\", \"description\": \"What to look for\"}}, \"required\": [\"query\"]}}\n</tools><|im_end|>\n<|im_start|>user\n<packet>\nnotes\n</packet>\n\nhi<|im_end|>\n<|im_start|>assistant\n<think></think>hey<|im_end|>\n<|im_start|>user\nlist files<|im_end|>\n<|im_start|>assistant\n<think></think>Sure. <tool_call>\n<function=bash>\n<parameter=command>\nls -la\n</parameter>\n<parameter=timeout>\n5\n</parameter>\n</function>\n</tool_call>\n\n<tool_call>\n<function=search_history>\n<parameter=query>\nfiles\n</parameter>\n</function>\n</tool_call><|im_end|>\n<|im_start|>tool\n<tool_response>\na.txt\nb.txt\n</tool_response><|im_end|>\n<|im_start|>tool\n<tool_response>\nnothing\n</tool_response><|im_end|>\n<|im_start|>assistant\n<think></think><tool_call>\n<function=search_history>\n<parameter=query>\nfiles\n</parameter>\n</function>\n</tool_call><|im_end|>\n<|im_start|>tool\n<tool_response>\nNo matches.\n</tool_response><|im_end|>\n<|im_start|>assistant\n<think></think>";
