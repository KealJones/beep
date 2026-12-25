import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { SHELLESS_LOOKUP_TOOLS as LOOKUP_TOOLS, type LogTurn } from "@beep/core";
import { chat } from "../src/chat.ts";
import { isMain, projectSlug, rewrite, turnStart, writeReplay } from "../src/proxy.ts";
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

test("turnStart makes a background task finishing after the answer its own turn, not part of the one before", () => {
  const NOTICE = "<task-notification>\n<task-id>b1</task-id>\n<status>failed</status>\n<summary>Background command \"run poker\" failed with exit code 1</summary>\n</task-notification>";
  const head = [
    { role: "user", content: "start the run" },
    { role: "assistant", content: [{ type: "tool_use", id: "t", name: "Bash", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: "started" }] },
    { role: "assistant", content: "It's running." },
  ];
  // after the answer, alone or behind Claude Code's warning text: a new turn
  const prompt = '(Background task finished: Background command "run poker" failed with exit code 1.)';
  assert.deepEqual(turnStart([...head, { role: "user", content: [{ type: "text", text: "[SYSTEM NOTIFICATION - NOT USER INPUT]\n\n" + NOTICE }] }]), { index: 4, prompt });
  assert.deepEqual(turnStart([...head, { role: "user", content: [REMINDER, { type: "text", text: NOTICE }] }]), { index: 4, prompt });
  // mid-turn, riding with a tool result: still the typed prompt's turn
  assert.deepEqual(turnStart([...head.slice(0, 2), { role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: "started" }, { type: "text", text: NOTICE }] }]), { index: 0, prompt: "start the run" });
  // with something typed alongside: the typed words are the prompt
  assert.deepEqual(turnStart([...head, { role: "user", content: [{ type: "text", text: NOTICE }, { type: "text", text: "go" }] }]), { index: 4, prompt: "go" });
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
  const lines = fs.readFileSync(path.join(config, "projects", "-w", `${id}.jsonl`), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(lines.map((l) => [l.type, l.sessionId, l.cwd]), [["user", id, "/w"], ["assistant", id, "/w"]]);
  assert.equal(lines[1].parentUuid, lines[0].uuid);
  assert.equal(lines[1].message.content[0].text, "hello");
});

/** A fake Messages API that streams: a title, a subagent's note, and for the main agent a Bash call when asked to run something. */
async function fakeApi() {
  const calls: { headers: http.IncomingHttpHeaders; body: any }[] = [];
  const server = http.createServer(async (req, res) => {
    let raw = "";
    for await (const c of req) raw += c;
    const body = JSON.parse(raw);
    calls.push({ headers: req.headers, body });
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
  const api = await fakeApi();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "beep-tui-"));
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "beep-work-")));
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
    const replay = fs.readFileSync(path.join(process.env.CLAUDE_CONFIG_DIR!, "projects", projectSlug(cwd)!, `${id}.jsonl`), "utf8").trim().split("\n");
    assert.equal(replay.length, 4);
    assert.equal(read(dir, "log.json").length, 6);
  } finally {
    api.close();
  }
});
