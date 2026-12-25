import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { LOOKUP_TOOLS, SEARCH_TOOL, SHELLESS_LOOKUP_TOOLS, type LogTurn } from "@beep/core";
import { chat, costLines, type ChatIO } from "../src/chat.ts";
import { liveFilter, lookupServer, planGist, runCode, tokensOf, updatePlan, writesOf, type Plan } from "../src/claude-code.ts";
import { useFake } from "../../../evals/test/fake-claude.ts";

const now = new Date(2026, 11, 5, 12);
const read = (dir: string, name: string) => JSON.parse(fs.readFileSync(path.join(dir, name), "utf8"));

/** `beep` (chat --code) against the fake Claude Code; `answer` types a line once an ask shows. */
function run(argv: string[], o: Partial<ChatIO> & { dir?: string; answer?: string } = {}) {
  const dir = o.dir ?? fs.mkdtempSync(path.join(os.tmpdir(), "beep-code-"));
  const output = new PassThrough();
  const input = new PassThrough();
  let text = "";
  output.on("data", (d) => {
    text += d;
    if (o.answer !== undefined && /\[n\] no › $/.test(text)) input.write(`${o.answer}\n`), (o.answer = undefined);
  });
  const done = chat(["--code", ...argv, "--dir", dir], { env: {}, output, input, interactive: o.answer !== undefined, loadEmbed: async () => undefined, now: () => now, cwd: o.cwd ?? dir, ...o });
  return { dir, done, text: () => text };
}

test("beep runs each turn as a fresh claude -p session with the packet in place of the history, and keeps the turn", async () => {
  const calls = useFake();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "beep-code-"));
  fs.writeFileSync(path.join(dir, "history.json"), JSON.stringify([{ id: "2026/11/20 (Fri)", date: "2026/11/20 (Fri)", turns: [{ role: "user", content: "My dog Biscuit hates the vacuum." }, { role: "assistant", content: "Poor Biscuit." }] }]));
  const r = run(["--once", "Does Biscuit still hate the vacuum?"], { dir });
  assert.equal(await r.done, 0, r.text());

  const [call] = calls();
  for (const a of ["-p", "--input-format", "--output-format", "--include-partial-messages", "--no-session-persistence", "--append-system-prompt-file"]) assert.ok(call!.args.includes(a), a);
  assert.deepEqual(call!.args.slice(call!.args.indexOf("--permission-prompt-tool"), call!.args.indexOf("--permission-prompt-tool") + 2), ["--permission-prompt-tool", "stdio"]);
  // The evals' rendering of the web chat's prompt: the packet (with the old history in it), then the message. No transcript.
  assert.match(call!.stdin, /^\[user\]\n<packet>[\s\S]*Biscuit hates the vacuum[\s\S]*<\/packet>[\s\S]*\[user\]\nDoes Biscuit still hate the vacuum\?$/);
  assert.equal(call!.cwd, fs.realpathSync(dir));

  assert.match(r.text(), /^Denver\n/m);
  assert.match(r.text(), /sent \d+ tokens in place of \d+ of history/);
  assert.match(r.text(), /1 turn so far: \$[\d.]+ here, about \$[\d.]+ as one long session/);
  const log: LogTurn[] = read(dir, "log.json");
  assert.deepEqual(log.slice(-2).map((t) => t.content), ["Does Biscuit still hate the vacuum?", "Denver"]);
  const record = read(dir, "packets.json")[log.at(-2)!.id];
  assert.equal(record.model, "claude-opus-5-5", "the model Claude Code said it ran");
  assert.equal(record.calls.length, 1);
  assert.equal(record.calls[0].cacheRead, 9200);
});

test("Claude Code's permission asks come to the terminal; [a] sends its suggested rule back, and the plan and calls carry to the next turn", async () => {
  const calls = useFake();
  process.env.FAKE_CLAUDE_MODE = "tool";
  try {
    const r = run(["--once", "say hi"], { answer: "a" });
    assert.equal(await r.done, 0, r.text());
    assert.match(r.text(), /Allow Bash\?[\s\S]*\$ echo hi[\s\S]*\[a\] yes, and don't ask again/);
    const answer = calls()[0]!.answers![0];
    assert.deepEqual(answer.response, { subtype: "success", request_id: "r1", response: { behavior: "allow", updatedInput: { command: "echo hi" }, updatedPermissions: [{ type: "addRules", rules: [{ toolName: "Bash", ruleContent: "echo:*" }] }] } });
    assert.match(r.text(), /· \$ echo hi\n[\s\S]* {4}hi\n/);
    assert.deepEqual(read(r.dir, "plan.json").items.map((i: { status: string }) => i.status), ["completed", "pending"]);

    delete process.env.FAKE_CLAUDE_MODE;
    const again = run(["--once", "and now?"], { dir: r.dir });
    assert.equal(await again.done, 0, again.text());
    // The last reply's calls and the open plan, through core's recent_calls, as the web chat sends them.
    const stdin = calls()[1]!.stdin;
    assert.match(stdin, /\(called recent_calls with \{\}\)/);
    assert.match(stdin, /\$ echo hi → hi/);
    assert.match(stdin, /plan in progress[^\n]*\[x\] say hi; \[ \] say bye/);
  } finally {
    delete process.env.FAKE_CLAUDE_MODE;
  }
});

test("with no one to ask, a permission ask is refused", async () => {
  const calls = useFake();
  process.env.FAKE_CLAUDE_MODE = "tool";
  try {
    const r = run(["--once", "say hi"]);
    assert.equal(await r.done, 0, r.text());
    assert.equal(calls()[0]!.answers![0].response.response.behavior, "deny");
    assert.match(r.text(), /Not allowed/);
  } finally {
    delete process.env.FAKE_CLAUDE_MODE;
  }
});

test("the hidden topics line never shows, and lands on the message as the web chat saves it", async () => {
  useFake();
  process.env.FAKE_CLAUDE_REPLY = "Hi there.\n<topics>life / small talk: said hi</topics>";
  try {
    const r = run(["--once", "hey"]);
    assert.equal(await r.done, 0, r.text());
    assert.doesNotMatch(r.text(), /<to|topics>|small talk/);
    const log: LogTurn[] = read(r.dir, "log.json");
    assert.equal(log.at(-1)!.content, "Hi there.");
    assert.deepEqual(log.at(-2)!.topics, ["life / small talk: said hi"]);
  } finally {
    delete process.env.FAKE_CLAUDE_REPLY;
  }
});

test("the next turn starts in the folder the last one ended in; a failed turn saves nothing", async () => {
  const calls = useFake();
  const moved = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "beep-moved-")));
  process.env.FAKE_CLAUDE_CWD = moved;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "beep-code-"));
  const output = new PassThrough();
  const input = new PassThrough();
  let text = "";
  output.on("data", (d) => (text += d));
  const done = chat(["--code", "--dir", dir], { env: {}, output, input, interactive: false, loadEmbed: async () => undefined, now: () => now, cwd: dir });
  input.end("one\ntwo\n");
  try {
    assert.equal(await done, 0, text);
    assert.deepEqual(calls().map((c) => c.cwd), [fs.realpathSync(dir), moved]);
  } finally {
    delete process.env.FAKE_CLAUDE_CWD;
  }

  process.env.FAKE_CLAUDE_MODE = "auth";
  try {
    const before = fs.readFileSync(path.join(dir, "log.json"), "utf8");
    const r = run(["--once", "three"], { dir });
    assert.equal(await r.done, 1);
    assert.match(r.text(), /Not logged in/);
    assert.equal(fs.readFileSync(path.join(dir, "log.json"), "utf8"), before);
  } finally {
    delete process.env.FAKE_CLAUDE_MODE;
  }
});

test("liveFilter holds back only what could start the topics line", () => {
  let shown = "";
  const f = liveFilter((s) => (shown += s));
  for (const piece of ["All done", ". <", "to", "pics>a / b</topics>"]) f.push(piece);
  f.end();
  assert.equal(shown.trimEnd(), "All done.");
  shown = "";
  f.push("x <t");
  assert.equal(shown, "x ");
  f.push("able>");
  f.end();
  assert.equal(shown, "x <table>");
});

test("the plan follows TodoWrite, the Task tools and ExitPlanMode, and drops out once nothing is open", () => {
  const plan: Plan = { items: [] };
  updatePlan(plan, "TaskCreate", { subject: "write tests" }, { task: { id: "7" } });
  updatePlan(plan, "TaskCreate", { subject: "open the PR" }, { task: { id: "8" } });
  updatePlan(plan, "TaskUpdate", { task_id: "7", status: "completed" });
  assert.equal(planGist(plan)?.gist, "[x] write tests; [ ] open the PR");
  updatePlan(plan, "TaskUpdate", { taskId: "8", status: "completed" });
  assert.equal(planGist(plan), undefined);
  updatePlan(plan, "ExitPlanMode", { plan: "1. refactor" });
  assert.match(planGist(plan)!.gist, /^1\. refactor/);
  updatePlan(plan, "TodoWrite", { todos: [{ content: "a", status: "in_progress" }] });
  assert.equal(planGist(plan)?.gist, "[>] a");
});

const biscuit = (dir: string) => fs.writeFileSync(path.join(dir, "history.json"), JSON.stringify([{ id: "2026/11/20 (Fri)", date: "2026/11/20 (Fri)", turns: [{ role: "user", content: "My dog Biscuit hates the vacuum." }, { role: "assistant", content: "Poor Biscuit." }] }]));

test("Claude Code gets Beep's lookups over MCP: the same tools, run in Beep against this turn's history", async () => {
  const calls = useFake();
  process.env.FAKE_CLAUDE_MODE = "mcp";
  try {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "beep-code-"));
    biscuit(dir);
    const r = run(["--once", "What does Biscuit hate?"], { dir });
    assert.equal(await r.done, 0, r.text());
    const [call] = calls();
    const config = JSON.parse(call!.args[call!.args.indexOf("--mcp-config") + 1]!);
    assert.equal(config.mcpServers.beep.type, "http");
    assert.equal(config.mcpServers.beep.alwaysLoad, true, "loaded whole, not deferred behind ToolSearch");
    assert.match(config.mcpServers.beep.url, /^http:\/\/localhost:\d+\/mcp\/[\w-]+$/);
    assert.equal(call!.mcp.init.serverInfo.name, "beep");
    assert.equal(call!.mcp.initialized, 202);
    assert.deepEqual(call!.mcp.list.tools.map((t: { name: string }) => t.name), LOOKUP_TOOLS.map((t) => t.name));
    assert.equal(call!.mcp.list.tools[0].description, SHELLESS_LOOKUP_TOOLS[0]!.description, "core's description, without the shell line Claude Code has no command for");
    assert.doesNotMatch(call!.mcp.list.tools[0].description, /bash|\/tmp/);
    // Claude Code's own ask is answered yes; Beep's settings decide when the call runs (search_history is allowed by default).
    assert.equal(call!.answers![0].response.response.behavior, "allow");
    assert.doesNotMatch(r.text(), /Allow|Search your past chats\?/);
    assert.equal(call!.mcp.call.isError, false);
    assert.match(call!.mcp.call.content[0].text, /Biscuit hates the vacuum/);
    // Shown and logged under Beep's name for the tool, so the next turn's recent_calls reads like the web chat's.
    assert.match(r.text(), /search_history\(“Biscuit”\)/);
    const log: LogTurn[] = read(dir, "log.json");
    assert.match(read(dir, "packets.json")[log.at(-2)!.id].log[0].call, /^search_history\(/);
  } finally {
    delete process.env.FAKE_CLAUDE_MODE;
  }
});

test("the range read and the user's settings: a turn ID range reads word for word, and a blocked tool stays blocked", async () => {
  const calls = useFake();
  process.env.FAKE_CLAUDE_MODE = "mcp";
  process.env.FAKE_CLAUDE_MCP_INPUT = JSON.stringify({ from: "", to: "" });
  try {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "beep-code-"));
    biscuit(dir);
    const r = run(["--once", "What happened first?"], { dir });
    assert.equal(await r.done, 0, r.text());
    assert.match(calls()[0]!.mcp.call.content[0].text, /My dog Biscuit hates the vacuum\.[\s\S]*Poor Biscuit\./);

    fs.writeFileSync(path.join(dir, "permissions.json"), JSON.stringify({ tools: { search_history: "deny" } }));
    const again = run(["--once", "And then?"], { dir });
    assert.equal(await again.done, 0, again.text());
    const blocked = calls()[1]!.mcp.call;
    assert.equal(blocked.isError, true);
    assert.match(blocked.content[0].text, /settings block/);
  } finally {
    delete process.env.FAKE_CLAUDE_MODE;
    delete process.env.FAKE_CLAUDE_MCP_INPUT;
  }
});

test("the lookup server only answers at its own address, and only for the tools it lists", async () => {
  const ran: string[] = [];
  const server = await lookupServer([SEARCH_TOOL], async (name) => (ran.push(name), { output: "found", isError: false, label: name }));
  try {
    const post = (url: string, body: unknown) => fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    assert.equal((await post(server.url.replace(/[\w-]+$/, "wrong"), { jsonrpc: "2.0", id: 1, method: "ping" })).status, 404);
    assert.equal((await fetch(server.url)).status, 405);
    // Named localhost so an org allowlist like http://localhost:*/* matches it, and reachable on IPv4 whatever localhost resolves to.
    assert.match(server.url, /^http:\/\/localhost:\d+\/mcp\//);
    assert.equal((await fetch(server.url.replace("localhost", "127.0.0.1"))).status, 405);
    assert.equal((await fetch(server.url, { method: "POST", body: "{" })).status, 400);
    const bash = await (await post(server.url, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "bash", arguments: { command: "rm -rf /" } } })).json();
    assert.equal(bash.result.isError, true);
    const ok = await (await post(server.url, { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "search_history", arguments: { query: "x" } } })).json();
    assert.deepEqual(ok.result, { content: [{ type: "text", text: "found" }], isError: false });
    assert.deepEqual(ran, ["search_history"]);
  } finally {
    await server.close();
  }
});

test("a reply cut at the output cap keeps every piece, not only the last one Claude Code reports", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "beep-cap-"));
  const bin = path.join(dir, "claude");
  const said = (id: string, text: string) => ({ type: "assistant", parent_tool_use_id: null, message: { id, content: [{ type: "text", text }] } });
  const events = [said("m1", "Half a thou"), said("m2", "ght."), { type: "result", subtype: "success", is_error: false, result: "ght." }];
  fs.writeFileSync(bin, `#!/bin/sh\ncat <<'EOF'\n${events.map((e) => JSON.stringify(e)).join("\n")}\nEOF\ncat > /dev/null\n`, { mode: 0o755 });
  const r = await runCode({ system: "S", messages: [{ role: "user", content: "hi" }], message: "hi", tool: async () => ({ output: "", isError: false, label: "" }) }, { bin, cwd: { dir }, write: () => {}, onStep: () => {}, approve: async () => "no", plan: { items: [] } });
  assert.equal(r.answer, "Half a thought.");
});

test("the cost line prices both sides with the cache the API says the calls wrote", () => {
  const usage = (h: number, m: number) => writesOf({ cache_creation_input_tokens: h + m, cache_creation: { ephemeral_1h_input_tokens: h } });
  assert.deepEqual(usage(700, 200), { cacheWrite: 200, cacheWrite1h: 700 });
  assert.deepEqual(writesOf({ cache_creation_input_tokens: 900 }), { cacheWrite: 900 }, "no split given");
  const log = [{ id: "1", role: "user", content: "hi", at: "" }, { id: "2", re: "1", role: "assistant", content: "hello", at: "" }] as LogTurn[];
  const priced = (h: number, m: number) => {
    const calls = [{ at: 0, input: 0, output: 0, ...usage(h, m) }, { at: 1, input: 0, output: 0, cacheWrite: 90_000, cacheWrite1h: 0, model: "claude-opus-5-5" }];
    assert.equal(tokensOf(calls).cacheWrite, h + m + 90_000);
    return costLines({ calls, context: 0 } as unknown as Parameters<typeof costLines>[0], "claude-opus-5-5", 0, log, { 1: { model: "claude-opus-5-5", context: 0, calls } } as unknown as Parameters<typeof costLines>[4])[1]!;
  };
  // 100K tokens written plus a subagent's 90K for 5 minutes ($0.45): $0.80 for an hour, $0.50 for 5 minutes, on both sides.
  assert.match(priced(100_000, 0), /: \$1\.25 here, about \$1\.25 as/);
  assert.match(priced(0, 100_000), /: \$0\.950 here, about \$0\.950 as/);
});
