import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { test, type TestContext } from "node:test";
import { SHELLESS_LOOKUP_TOOLS as LOOKUP_TOOLS, type LogTurn } from "@beep/core";
import { chat } from "../src/chat.ts";
import { Answer, codeProxy, isMain, projectSlug, rewrite, turnStart, writeReplay, type Agent } from "../src/proxy.ts";
import { useFake } from "../../../evals/test/fake-claude.ts";

const read = (dir: string, name: string) => JSON.parse(fs.readFileSync(path.join(dir, name), "utf8"));
const REMINDER = { type: "text", text: "<system-reminder>\nCLAUDE.md: be brief\n</system-reminder>" };

test("turnStart finds the last typed prompt, past tool results and Claude Code's own notices", () => {
  const messages = [
    { role: "user", content: [REMINDER, { type: "text", text: "first" }] },
    { role: "assistant", content: "ok" },
    { role: "user", content: "second" },
    { role: "assistant", content: [{ type: "tool_use", id: "t", name: "Bash", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: "ran" }] },
    { role: "user", content: "<system-reminder> [SYSTEM NOTIFICATION] task done</system-reminder>" },
  ];
  assert.deepEqual(turnStart(messages), { index: 2, prompt: "second" });
  assert.equal(turnStart([{ role: "user", content: [REMINDER] }]), undefined);
});

test("turnStart skips the untagged instructions a skill or loaded tool sends with its result", () => {
  const SKILL = "# Claude in Chrome browser automation\n\nNever reuse tab IDs from a previous/other session.";
  const call = { role: "assistant", content: [{ type: "tool_use", id: "s", name: "Skill", input: {} }] };
  const result = { type: "tool_result", tool_use_id: "s", content: "Launching skill: claude-in-chrome" };
  const head = [{ role: "user", content: "can you control chrome?" }, call];
  // merged into the result's message, as the API gets it
  assert.deepEqual(turnStart([...head, { role: "user", content: [result, { type: "text", text: SKILL }] }]), { index: 0, prompt: "can you control chrome?" });
  // or as its own message right after
  assert.deepEqual(turnStart([...head, { role: "user", content: [result] }, { role: "user", content: SKILL }]), { index: 0, prompt: "can you control chrome?" });
});

test("isMain is the main agent only: not a subagent, a session title or compaction", () => {
  const body = { tools: [{ name: "Bash" }], messages: [{ role: "user", content: "hi" }] };
  assert.equal(isMain({}, body), true);
  assert.equal(isMain({ "x-claude-code-agent-id": "a1" }, body), false);
  assert.equal(isMain({}, { messages: body.messages }), false);
  assert.equal(isMain({}, { ...body, messages: [{ role: "user", content: "CRITICAL: Respond with TEXT ONLY. Summarize." }] }), false);
});

test("isMain leaves out Claude Code's side calls: a web search, an agent hook, and what it forks from the conversation", () => {
  const mark = { cache_control: { type: "ephemeral" } };
  const tools = [{ name: "Agent" }, { name: "Bash" }];
  const chat = [{ role: "user", content: "hi" }, { role: "assistant", content: [{ type: "text", text: "hello", ...mark }] }];
  const main = [chat[0]!, { role: "assistant", content: "hello" }, { role: "user", content: [{ type: "text", text: "next", ...mark }] }, { role: "system", content: [] }];
  assert.equal(isMain({}, { tools, messages: main }), true);
  assert.equal(isMain({}, { tools: [...tools, { name: "StructuredOutput" }], messages: main }), true, "claude -p --json-schema");
  // The side calls carry the same tools and headers; the cache's mark stays on the message before theirs.
  for (const own of ["[SUGGESTION MODE: Suggest what the user might type next.]", "The user stepped away and is coming back. Recap.", [{ type: "text", text: "<system-reminder>This is a side question</system-reminder>" }, { type: "text", text: "what is up" }]])
    assert.equal(isMain({}, { tools, messages: [...chat, { role: "user", content: own }] }), false, JSON.stringify(own));
  assert.equal(isMain({}, { tools, messages: [{ role: "user", content: "[SUGGESTION MODE: Suggest.]" }] }), false, "with prompt caching off");
  assert.equal(isMain({}, { tools: [{ type: "web_search_20250305", name: "web_search" }], messages: [{ role: "user", content: "Perform a web search for the query: beep" }] }), false);
  assert.equal(isMain({}, { tools: [{ name: "Bash" }, { name: "StructuredOutput" }], messages: main }), false);
});

test("after an Esc, only what was typed since is the prompt, and it starts a turn of its own", () => {
  const MARK = { type: "text", text: "[Request interrupted by user]\n" };
  assert.deepEqual(turnStart([{ role: "user", content: [REMINDER, { type: "text", text: "first" }, MARK, { type: "text", text: "yes" }] }]), { index: 0, prompt: "yes" });
  // Esc during a tool call: the mark and the next prompt ride with the tool's result.
  const call = [{ role: "user", content: "run it" }, { role: "assistant", content: [{ type: "tool_use", id: "t", name: "Bash", input: {} }] }];
  const result = { type: "tool_result", tool_use_id: "t", content: "rejected", is_error: true };
  const mark = { type: "text", text: "[Request interrupted by user for tool use]" };
  const merged = [...call, { role: "user", content: [result, mark, { type: "text", text: "not that" }] }];
  assert.deepEqual(turnStart(merged), { index: 2, prompt: "not that" });
  assert.deepEqual(rewrite({ messages: merged }, 2, { system: "S", user: "PACKET" }).messages, [{ role: "user", content: [{ type: "text", text: "PACKET" }] }]);
  assert.deepEqual(turnStart([...call, { role: "user", content: [result, mark] }, { role: "user", content: "not that" }]), { index: 3, prompt: "not that" });
  // Nothing typed since: still the turn it was.
  assert.deepEqual(turnStart([...call, { role: "user", content: [result, mark] }]), { index: 0, prompt: "run it" });
});

test("a call's cache writes keep the TTL split the API gives, even when its last event leaves it out", () => {
  const a = new Answer();
  a.event("message_start", { message: { model: "m", usage: { input_tokens: 1, cache_creation_input_tokens: 900, cache_creation: { ephemeral_5m_input_tokens: 200, ephemeral_1h_input_tokens: 700 } } } });
  a.event("message_delta", { delta: { stop_reason: "end_turn" }, usage: { output_tokens: 5, cache_creation_input_tokens: 900 } });
  const { at: _, ...call } = a.call();
  assert.deepEqual(call, { input: 1, output: 5, cacheRead: 0, cacheWrite: 200, cacheWrite1h: 700 });
});

/** The proxy with a fake API: each reply is its text and why it stopped; "hang" never ends. Returns what each turn saved. */
async function proxied(t: TestContext, replies: [text: string, stop: string][]) {
  const saved: [string, string][] = [];
  const sent: any[] = [];
  const proxy = await codeProxy({
    upstream: "http://api",
    plan: { items: [] },
    runTurn: async (prompt, agent: Agent) => {
      const run = await agent.run({ system: "S", messages: [{ role: "user", content: prompt }], message: prompt, tool: async () => ({ output: "", isError: false, label: "" }) });
      saved.push([prompt, run.answer]);
    },
    fetch: (async (_url: string, init: RequestInit) => {
      sent.push(JSON.parse(Buffer.from(init.body as Uint8Array).toString()));
      const [text, stop] = replies.shift()!;
      const ev = (type: string, data: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
      const body = new ReadableStream({
        start(c) {
          c.enqueue(new TextEncoder().encode(ev("content_block_start", { index: 0, content_block: { type: "text", text: "" } }) + ev("content_block_delta", { index: 0, delta: { type: "text_delta", text } })));
          if (stop === "hang") return void init.signal!.addEventListener("abort", () => c.error(new Error("aborted")));
          c.enqueue(new TextEncoder().encode(ev("message_delta", { delta: { stop_reason: stop } })));
          c.close();
        },
      });
      return new Response(body, { headers: { "content-type": "text/event-stream" } });
    }) as unknown as typeof fetch,
  });
  t.after(proxy.close);
  const call = (messages: unknown[], more: object = {}, signal?: AbortSignal) =>
    fetch(`${proxy.url}/v1/messages`, { method: "POST", body: JSON.stringify({ model: "m", stream: true, tools: [{ name: "Bash" }], messages, ...more }), signal });
  return { proxy, saved, sent, call };
}

test("a web search made mid-turn goes through as it is, and the turn it's for is still the one saved", async (t) => {
  const { proxy, saved, sent, call } = await proxied(t, [["results", "end_turn"], ["Found it.", "end_turn"]]);
  const ask = [{ role: "user", content: "find the news" }];
  assert.match(await (await call(ask)).text(), /mcp__beep__packet/);
  const search = { tools: [{ type: "web_search_20250305", name: "web_search" }] };
  assert.match(await (await call([{ role: "user", content: "Perform a web search for the query: news" }], search)).text(), /results/);
  assert.deepEqual(sent[0], { model: "m", stream: true, ...search, messages: [{ role: "user", content: "Perform a web search for the query: news" }] });
  await (await call(ask)).text();
  await proxy.close();
  assert.deepEqual(saved, [["find the news", "Found it."]]);
});

test("a reply that's stopped keeps the text that arrived, and one cut at the output cap keeps every piece", async (t) => {
  const { proxy, saved, call } = await proxied(t, [["Half a thou", "max_tokens"], ["ght.", "end_turn"], ["I can't.\n<topics>a / b</topics>", "refusal"], ["You were sayi", "hang"], ["On my w\n<topi", "hang"]]);
  const first = [{ role: "user", content: "one" }];
  await (await call(first)).text();
  await (await call(first)).text();
  await (await call([...first, { role: "assistant", content: "Half a thou" }, { role: "user", content: "<system-reminder>Output token limit hit. Resume directly.</system-reminder>" }])).text();
  for (const prompt of ["two", "three", "four"]) {
    await (await call([{ role: "user", content: prompt }])).text();
    const esc = new AbortController();
    const res = await call([{ role: "user", content: prompt }], {}, esc.signal);
    if (prompt === "two") await res.text();
    else await res.body!.getReader().read();
    // Esc on the third; the fourth is still streaming when Claude Code exits.
    if (prompt === "three") esc.abort();
  }
  await proxy.close();
  assert.deepEqual(saved, [
    ["one", "Half a thought."],
    ["two", "I can't.\n\n(Stopped before finishing.)"],
    ["three", "You were sayi\n\n(Stopped before finishing.)"],
    ["four", "On my w\n\n(Stopped before finishing.)"],
  ]);
});

test("rewrite keeps Claude Code's system, reminders and turn, and puts Beep's packet in place of the older messages", () => {
  const body = {
    model: "m",
    system: [{ type: "text", text: "You are Claude Code." }],
    messages: [
      { role: "user", content: [REMINDER, { type: "text", text: "old question" }] },
      { role: "assistant", content: "old answer" },
      { role: "system", content: [] },
      { role: "system", content: "env: linux" },
      { role: "user", content: "new question" },
      { role: "assistant", content: [{ type: "tool_use", id: "t", name: "Bash", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: "ran" }] },
    ],
  };
  const out = rewrite(body, 4, { system: "BEEP SYSTEM", user: "PACKET + new question" });
  assert.deepEqual(out.system, [{ type: "text", text: "You are Claude Code." }, { type: "text", text: "BEEP SYSTEM" }]);
  assert.deepEqual(out.messages, [
    { role: "user", content: [REMINDER, { type: "text", text: "PACKET + new question" }] },
    { role: "system", content: "env: linux" },
    ...body.messages.slice(5),
  ]);
});

test("writeReplay writes the chat as a Claude Code session for the folder, with the same ID each time", () => {
  const config = fs.mkdtempSync(path.join(os.tmpdir(), "beep-replay-"));
  assert.equal(projectSlug("/home/me/my.project"), "-home-me-my-project");
  assert.equal(writeReplay([], "/w", config), undefined);
  const log = [
    { id: "1", role: "user", content: "hi", at: "2026-12-06T00:00:00Z" },
    { id: "2", role: "assistant", content: "hello", at: "2026-12-06T00:00:01Z" },
  ] as unknown as LogTurn[];
  const id = writeReplay(log, "/w", config)!;
  assert.equal(writeReplay(log, "/w", config), id);
  const file = path.join(config, "projects", "-w", `${id}.jsonl`);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const lines = fs.readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(lines.map((l) => [l.type, l.sessionId, l.cwd]), [["user", id, "/w"], ["assistant", id, "/w"]]);
  assert.equal(lines[1].parentUuid, lines[0].uuid);
  assert.equal(lines[1].message.content[0].text, "hello");
});

/** A fake Messages API that streams: a title, a subagent's note, and for the main agent a Bash call when asked to run something. */
async function fakeApi(onCall = () => {}) {
  const calls: { headers: http.IncomingHttpHeaders; body: any }[] = [];
  const server = http.createServer(async (req, res) => {
    let raw = "";
    for await (const c of req) raw += c;
    const body = JSON.parse(raw);
    calls.push({ headers: req.headers, body });
    onCall();
    const last = body.messages.at(-1);
    const after = Array.isArray(last.content) && last.content.some((b: any) => b.type === "tool_result");
    const sent = JSON.stringify(last.content);
    const block = !body.tools
      ? { type: "text", text: "Title" }
      : req.headers["x-claude-code-agent-id"]
        ? { type: "text", text: "Looked." }
        : after
          ? { type: "text", text: "Ran it.\n<topics>work / shell: ran a command</topics>" }
          : /run something/.test(sent)
            ? { type: "tool_use", id: "t1", name: "Bash", input: { command: "echo hi" } }
            : { type: "text", text: "Hi.\n<topics>life / small talk: said hi</topics>" };
    const ev = (type: string, data: object) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    res.writeHead(200, { "content-type": "text/event-stream" });
    ev("message_start", { message: { model: body.model, usage: { input_tokens: 100, cache_read_input_tokens: 50, output_tokens: 1 } } });
    if (block.type === "text") {
      ev("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
      // Split inside the marker, the way a stream can.
      for (const piece of block.text!.split(/(?<=<to)/)) ev("content_block_delta", { index: 0, delta: { type: "text_delta", text: piece } });
    } else {
      ev("content_block_start", { index: 0, content_block: { ...block, input: {} } });
      ev("content_block_delta", { index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(block.input) } });
    }
    ev("content_block_stop", { index: 0 });
    ev("message_delta", { delta: { stop_reason: block.type === "text" ? "end_turn" : "tool_use" }, usage: { output_tokens: 7 } });
    ev("message_stop", {});
    res.end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, calls, close: () => server.close() };
}

test("beep runs the real Claude Code through its proxy: Beep's packet in place of the history, the same all turn, the chat kept and replayed", async () => {
  const runs = useFake();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "beep-tui-"));
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "beep-work-")));
  // What Claude Code had to resume from while it ran.
  const replays = path.join(process.env.CLAUDE_CONFIG_DIR!, "projects", projectSlug(cwd)!);
  let replay = "";
  const api = await fakeApi(() => fs.existsSync(replays) && fs.readdirSync(replays).forEach((f) => (replay = `${f}\n${fs.readFileSync(path.join(replays, f), "utf8")}`)));
  const launch = (prompts: string[]) =>
    chat(["--tui", "--dir", dir], { env: { ...process.env, FAKE_CLAUDE_MODE: "tui", FAKE_CLAUDE_PROMPTS: JSON.stringify(prompts), ANTHROPIC_BASE_URL: api.url }, output: new PassThrough(), loadEmbed: async () => undefined, cwd });
  try {
    assert.equal(await launch(["hello", "run something"]), 0, fs.readFileSync(path.join(dir, "code.log"), "utf8"));

    // What Claude Code showed: the answers, never the hidden topics line.
    const [first] = runs();
    assert.deepEqual(first!.shown!.map((s: string) => s.trimEnd()), ["Hi.", "Ran it."]);
    assert.equal(first!.cwd, cwd);
    assert.ok(!first!.args.includes("--resume"), "nothing to replay yet");
    assert.deepEqual(first!.args.slice(first!.args.indexOf("--allowedTools"), first!.args.indexOf("--allowedTools") + 2), ["--allowedTools", "mcp__beep"]);

    const main = api.calls.filter((c) => c.body.tools && !c.headers["x-claude-code-agent-id"]);
    assert.equal(main.length, 3);
    for (const c of main) {
      assert.ok(!JSON.stringify(c.body).includes("mcp__beep__packet"), "the packet call is for the screen only");
      assert.equal(c.body.system[0].text, "You are Claude Code.");
      assert.equal(c.body.system.length, 2, "Beep's system prompt after Claude Code's");
      assert.deepEqual(c.body.messages[0].content[0], REMINDER, "Claude Code's context reminders stay");
    }
    // Turn 2: the "hello" exchange is gone, Beep's rendered turn (packet + prompt) stands in, and both of its calls send the same one.
    // Every lookup Beep's prompt and packet can name is a loaded tool, not one deferred behind ToolSearch.
    for (const c of main) {
      const names = c.body.tools.map((t: { name: string }) => t.name);
      for (const t of LOOKUP_TOOLS) assert.ok(names.includes(`mcp__beep__${t.name}`), t.name);
      // Claude Code's Bash has no search_history command, so neither Beep's prompt nor the tool mentions one.
      assert.doesNotMatch(c.body.system[1].text, /bash|\/tmp/i);
      assert.doesNotMatch(c.body.tools.find((t: { name: string }) => t.name === "mcp__beep__search_history").description, /bash|\/tmp/i);
    }
    const [, call1, call2] = main;
    assert.match(call1!.body.messages[0].content.at(-1).text, /\[user\]\nrun something$/);
    assert.equal(call1!.body.messages.length, 1);
    assert.deepEqual(call2!.body.messages[0], call1!.body.messages[0]);
    assert.deepEqual(call2!.body.system, call1!.body.system);
    assert.deepEqual(call2!.body.messages.slice(1).map((m: any) => m.role), ["assistant", "user"]);
    // Subagents and titles go through as they were.
    const sub = api.calls.find((c) => c.headers["x-claude-code-agent-id"])!;
    assert.equal(sub.body.system, "You are an agent for Claude Code.");
    assert.equal(api.calls.filter((c) => !c.body.tools)[0]!.body.messages[0].content, "hello");

    // Saved the web chat's way: the answers with their topics, the tool step, and every call's cost, the subagent's too.
    const log: LogTurn[] = read(dir, "log.json");
    assert.deepEqual(log.map((t) => t.content), ["hello", "Hi.", "run something", "Ran it."]);
    assert.deepEqual(log[2]!.topics, ["work / shell: ran a command"]);
    const record = read(dir, "packets.json")[log[2]!.id];
    assert.equal(record.calls.length, 4, "two main calls and the subagent's after each tool call (the fake makes one after the packet call too)");
    assert.ok(JSON.stringify(read(dir, `turns/${log[2]!.id.slice(0, 4)}-${log[2]!.id.slice(4, 6)}-${log[2]!.id.slice(6, 8)}/${log[2]!.id}.json`)).includes("echo hi"));

    // The next launch opens on the whole chat.
    assert.equal(await launch(["again"]), 0);
    const second = runs()[1]!;
    const id = second.args[second.args.indexOf("--resume") + 1]!;
    const [name, ...lines] = replay.trim().split("\n");
    assert.equal(name, `${id}.jsonl`);
    assert.equal(lines.length, 4);
    assert.deepEqual(fs.readdirSync(replays), [], "the copy of the chat goes when beep exits");
    assert.equal(read(dir, "log.json").length, 6);
  } finally {
    api.close();
  }
});
