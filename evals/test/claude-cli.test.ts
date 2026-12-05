// The claude-cli backend against a fake `claude` on PATH (fixtures/fake-claude), and against the JSON a real
// `claude -p "say ok" --output-format json --tools ""` printed on a machine that wasn't logged in (Claude Code 2.1.334).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { costOf, PROFILES } from "@beep/core";
import { checkResult, ClaudeCliFatal, ClaudeCliModel, parseResult } from "../src/claude-cli.ts";
import { isOutage, type ModelRequest } from "../src/model.ts";
import { renderMessages, renderSystem } from "../src/subagent.ts";
import { runEval, summarize } from "../src/run.ts";
import type { Question } from "../src/longmemeval.ts";
import { useFake } from "./fake-claude.ts";

// Trimmed from the real smoke call: what an unauthenticated `claude -p` prints (exit code 1).
const NOT_LOGGED_IN = `{"duration_api_ms":0,"stop_reason":"stop_sequence","session_id":"d6120a1e-01a9-41d3-86e9-6a4200ab9099","total_cost_usd":0,"usage":{"input_tokens":0,"cache_creation_input_tokens":0,"cache_read_input_tokens":0,"output_tokens":0,"cache_creation":{"ephemeral_1h_input_tokens":0,"ephemeral_5m_input_tokens":0},"iterations":[]},"modelUsage":{},"permission_denials":[],"terminal_reason":"api_error","is_error":true,"num_turns":1,"subtype":"success","api_error_status":null,"result":"Authentication error · This may be a temporary network issue, please try again","type":"result","duration_ms":333}`;

test("the real not-logged-in result reads as a fatal login error, at no cost", () => {
  const r = parseResult(NOT_LOGGED_IN);
  assert.equal(r.isError, true);
  assert.equal(r.reportedCost, 0);
  assert.deepEqual(r.usage, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0 });
  assert.throws(() => checkResult(r), ClaudeCliFatal);
});

test("usage sums every model Claude Code called and prices each at list price, cache reads and 1-hour writes apart", () => {
  const out = JSON.stringify({
    type: "result",
    subtype: "success",
    is_error: false,
    result: "ok",
    session_id: "s",
    total_cost_usd: 0.5,
    usage: {},
    modelUsage: {
      "claude-opus-5-5": { inputTokens: 1000, outputTokens: 100, cacheReadInputTokens: 50_000, cacheCreationInputTokens: 2000, cacheCreationEphemeral1hInputTokens: 2000, costUSD: 0.4 },
      "claude-haiku-5-5": { inputTokens: 300, outputTokens: 20, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 0.1 },
    },
  });
  const r = parseResult(out);
  assert.deepEqual(r.usage, { input: 1300, output: 120, cacheRead: 50_000, cacheWrite: 0, cacheWrite1h: 2000 });
  const opus = costOf("claude-opus-5-5", { input: 1000, output: 100, cacheRead: 50_000, cacheWrite: 0, cacheWrite1h: 2000 });
  assert.ok(Math.abs(r.cost - opus - costOf("claude-haiku-5-5", { input: 300, output: 20 })) < 1e-12);
  assert.equal(r.reportedCost, 0.5);
});

test("a stream-json run's result and its compaction boundaries are both read", () => {
  const lines = [{ type: "system", subtype: "init" }, { type: "system", subtype: "compact_boundary", compact_metadata: { trigger: "auto", pre_tokens: 380_000 } }, { type: "result", subtype: "success", is_error: false, result: "Got it.", session_id: "s", total_cost_usd: 0, modelUsage: {} }];
  const r = parseResult(lines.map((l) => JSON.stringify(l)).join("\n"));
  assert.equal(r.text, "Got it.");
  assert.equal(r.compactions, 1);
});

test("a usage limit or API error is an outage, left out of accuracy, not a wrong answer", () => {
  const r = { ...parseResult(NOT_LOGGED_IN), text: "Claude usage limit reached. Your limit will reset at 5pm." };
  assert.throws(() => checkResult(r), (e) => isOutage(e));
});

const req = (o: Partial<ModelRequest> = {}): ModelRequest => ({ model: "claude-haiku-5-5", system: "Be brief.", messages: [{ role: "user", content: "Where is my sister moving?" }], maxTokens: 4000, purpose: "reader", ...o });

test("each call is one `claude -p` with no tools, no MCP, no saved session, the rendered system prompt and the messages on stdin", async () => {
  const log = useFake();
  process.env.ANTHROPIC_API_KEY = "sk-test-not-used";
  const tools = [{ name: "search_history", description: "Search past chats.", input_schema: { type: "object" as const, properties: { query: { type: "string" } } } }];
  const request = req({ tools, toolChoice: "auto" });
  const res = await new ClaudeCliModel().complete(request);
  // The fake answers a request that offers tools with a <tool_call> line, which comes back as a real tool call.
  assert.deepEqual(res.toolCalls.map((c) => [c.name, c.input]), [["search_history", { query: "sister" }]]);
  const [call] = log();
  assert.ok(call);
  for (const a of ["-p", "--output-format", "json", "--model", "claude-haiku-5-5", "--strict-mcp-config", "--no-session-persistence"]) assert.ok(call.args.includes(a), a);
  assert.equal(call.args[call.args.indexOf("--tools") + 1], "");
  assert.ok(!call.args.includes("--bare"), "--bare never reads the plan's login");
  assert.equal(call.stdin, renderMessages(request));
  assert.match(renderSystem(request), /<tool_call>/);
  assert.equal(call.env.CLAUDE_CODE_DISABLE_CLAUDE_MDS, "1");
  assert.equal(call.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS, "4000");
  assert.equal(call.env.ANTHROPIC_API_KEY, undefined, "runs on the plan, never on an API key");
  delete process.env.ANTHROPIC_API_KEY;
  assert.deepEqual(readdirSync(call.cwd), [], "runs in an empty folder, so no CLAUDE.md or project settings are found");
  assert.ok(res.reportedCost! > 0 && res.cost! > 0);
});

test("not logged in: the first call fails with a clear message and later calls fail at once without running claude", async () => {
  const log = useFake();
  process.env.FAKE_CLAUDE_MODE = "auth";
  const model = new ClaudeCliModel();
  await assert.rejects(model.complete(req()), /log in/);
  await assert.rejects(model.complete(req()), ClaudeCliFatal);
  assert.equal(log().length, 1);
  delete process.env.FAKE_CLAUDE_MODE;
});

test("a missing claude binary is a clear, fatal error", async () => {
  await assert.rejects(new ClaudeCliModel({ bin: "claude-not-installed-here" }).complete(req()), /No `claude` on PATH/);
});

test("the harness runs end to end on claude-cli: reader, BEAM's rubric judge, nugget scores averaged", async () => {
  useFake();
  const q: Question = {
    id: "beam-100K-1-information_extraction-0",
    type: "information_extraction",
    question: "Where is my sister moving?",
    date: "2024/04/25 (Thu) 00:00",
    answer: "Denver",
    rubric: ["LLM response should state: Denver", "LLM response should state: next month"],
    abstention: false,
    sessions: [{ id: "chat-1", date: "2024/04/01 (Mon) 00:00", turns: [{ role: "user", content: "my sister is moving to Denver next month" }] }],
    evidence: { sessions: [], turns: [] },
  };
  const answers = await runEval([q], { arms: ["packet-notools"], reader: "claude-haiku-5-5", judgeModel: "claude-sonnet-5-5", profile: PROFILES.claude, concurrency: 1, model: new ClaudeCliModel() });
  const [a] = answers;
  assert.equal(a!.error, undefined);
  assert.equal(a!.answer, "Denver");
  // The fake judge gives every rubric item 0.5.
  assert.equal(a!.score, 0.5);
  assert.equal(a!.pass, false);
  assert.equal(summarize(answers, ["packet-notools"])[0]!.accuracy, 0.5);
  assert.ok(a!.calls.every((c) => c.reportedCost !== undefined && c.cost > 0));
});

test("an answer that ran past the output cap comes back whole from stream-json, not just its last piece", async () => {
  const { parseResult } = await import("../src/claude-cli.ts");
  const line = (o: unknown) => JSON.stringify(o);
  const out = [
    line({ type: "assistant", message: { content: [{ type: "text", text: "Let me look. " }, { type: "tool_use", id: "t", name: "x", input: {} }] } }),
    line({ type: "assistant", message: { content: [{ type: "text", text: "Part one, cut at the cap and contin" }] } }),
    line({ type: "assistant", message: { content: [{ type: "text", text: "ued in a second message." }] } }),
    line({ type: "result", subtype: "success", is_error: false, result: "ued in a second message.", session_id: "s", usage: {}, modelUsage: {} }),
  ].join("\n");
  assert.equal(parseResult(out).text, "Part one, cut at the cap and continued in a second message.");
});

test("a tool call in Claude's own <invoke> format runs as a call, the first one only, not as the answer", async () => {
  const { replyFrom } = await import("../src/subagent.ts");
  const req = { model: "m", system: "", messages: [], tools: [{ name: "search_history", description: "", input_schema: { type: "object" as const } }], maxTokens: 10, purpose: "reader" as const };
  const text = '<invoke name="search_history">\n<parameter name="query">Carla</parameter>\n<parameter name="limit">5</parameter>\n</invoke>\n\n<invoke name="bash">\n<parameter name="command">ls</parameter>\n</invoke>\nThe searches came back blank.';
  const r = replyFrom(req, text, "id", { input: 0, output: 0 }, 0);
  assert.deepEqual(r.toolCalls, [{ id: "id", name: "search_history", input: { query: "Carla", limit: 5 } }]);
  assert.equal(r.text, "");
});

test("the result is found when a build prints another object or text on the same line, or the object over several lines", () => {
  const result = { type: "result", subtype: "success", is_error: false, result: "hi {not json} \"quoted\"", usage: { input_tokens: 5, output_tokens: 1 } };
  for (const out of [
    `{"type":"notice","text":"update available {soon}"}${JSON.stringify(result)}\n`,
    `starting… ${JSON.stringify(result)} done`,
    JSON.stringify(result, null, 2),
    `${JSON.stringify({ type: "system" })}\n${JSON.stringify(result)}\n`,
  ])
    assert.equal(parseResult(out).text, result.result);
});

test("several <tool_call> lines in one reply come back as several calls; a broken one is skipped", async () => {
  const { replyFrom } = await import("../src/subagent.ts");
  const req = { model: "m", system: "s", messages: [], tools: [{ name: "remember", input_schema: { type: "object" } }], maxTokens: 10, purpose: "look-back" } as never;
  const text = '<tool_call>{"name": "remember", "input": {"topic": "editing", "value": "AI tools first, manual last"}}</tool_call>\n<tool_call>{"name": "remember", "input": {"topic": "sessions", "value": "30-minute bursts"}}</tool_call>\n<tool_call>{"name": oops}</tool_call>';
  const r = replyFrom(req, text, "toolu_x", { input: 1, output: 1 }, 0);
  assert.deepEqual(r.toolCalls.map((c) => [c.id, c.input.topic]), [["toolu_x", "editing"], ["toolu_x_1", "sessions"]]);
});

test("a tool call with an unescaped quote or a raw newline in a string is repaired, not dropped", async () => {
  const { parseCall, replyFrom } = await import("../src/subagent.ts");
  assert.deepEqual(parseCall('{"name": "gist", "input": {"gist": "Said "I prefer Bootstrap", then asked about Sass"}}'), { name: "gist", input: { gist: 'Said "I prefer Bootstrap", then asked about Sass' } });
  assert.deepEqual(parseCall('{"name": "gist", "input": {"gist": "line one\nline two"}}'), { name: "gist", input: { gist: "line one\nline two" } });
  assert.equal(parseCall("{not json"), undefined);
  const req = { model: "m", messages: [], tools: [{ name: "gist", input_schema: { type: "object" } }] } as unknown as ModelRequest;
  const text = '<tool_call>{"name": "remember", "input": {"topic": "css", "value": "Bootstrap"}}</tool_call>\n<tool_call>{"name": "gist", "input": {"gist": "Chose "Bootstrap" over Foundation"}}</tool_call>';
  assert.deepEqual(replyFrom(req, text, "t", { input: 0, output: 0 }, 0).toolCalls.map((c) => c.name), ["remember", "gist"]);
});

test("a gist written in <invoke> form beside <tool_call> lines is kept", async () => {
  const { replyFrom } = await import("../src/subagent.ts");
  const req = { model: "m", messages: [], tools: [{ name: "gist", input_schema: { type: "object" } }] } as unknown as ModelRequest;
  const text = '<tool_call>{"name": "remember", "input": {"topic": "css", "value": "Bootstrap"}}</tool_call>\n<invoke name="gist"><parameter name="gist">Asked about Bootstrap</parameter></invoke>';
  assert.deepEqual(replyFrom(req, text, "t", { input: 0, output: 0 }, 0).toolCalls.map((c) => [c.name, c.input]), [["remember", { topic: "css", value: "Bootstrap" }], ["gist", { gist: "Asked about Bootstrap" }]]);
});

test("the full arm's transcript goes in once as a saved session turn; each question forks it, so the history is read from cache", async () => {
  const log = useFake();
  const { TRANSCRIPT_ASK } = await import("../src/claude-cli.ts");
  const prefix = "Past chats:\n\n[2024/03/15] user: My first sprint ends on March 29.";
  const ask = (question: string, p = prefix) => req({ messages: [{ role: "user", content: `${p}\n\n${question}` }], cachePrefix: p });
  const model = new ClaudeCliModel();
  const a = await model.complete(ask("When does my first sprint end?"));
  const b = await model.complete(ask("What did I say about the sprint?"));
  const calls = log();
  assert.equal(calls.length, 3, "one ingest, then one fork per question");
  const [ingest, q1, q2] = calls;
  // The ingest is saved (no --no-session-persistence), named, and its compaction window sits past any transcript.
  assert.ok(!ingest!.args.includes("--no-session-persistence") && ingest!.args.includes("--session-id"));
  assert.equal(ingest!.args[ingest!.args.indexOf("--autocompact") + 1], "1000k");
  assert.equal(ingest!.stdin, renderMessages({ ...ask(""), messages: [{ role: "user", content: prefix + TRANSCRIPT_ASK }] }));
  const id = ingest!.args[ingest!.args.indexOf("--session-id") + 1];
  for (const [q, text] of [[q1, "When does my first sprint end?"], [q2, "What did I say about the sprint?"]] as const) {
    assert.equal(q!.args[q!.args.indexOf("--resume") + 1], id);
    assert.ok(q!.args.includes("--fork-session") && q!.args.includes("--no-session-persistence"), "forks aren't saved");
    assert.equal(q!.args[q!.args.indexOf("--autocompact") + 1], "1000k");
    assert.equal(q!.stdin, renderMessages({ ...ask(""), messages: [{ role: "user", content: text }] }), "only the question goes on stdin");
  }
  // The ingest's cost rides on the first question alone.
  assert.ok(a.cost! > b.cost!);
  // Another transcript gets its own session; a request without the hint runs as before.
  await model.complete(ask("Anything else?", "Past chats:\n\n[2024/04/05] user: The API averages 250ms."));
  await model.complete(req());
  const more = log().slice(3);
  assert.equal(more.length, 3);
  assert.ok(more[0]!.args.includes("--session-id") && more[0]!.args[more[0]!.args.indexOf("--session-id") + 1] !== id);
  assert.ok(!more[2]!.args.includes("--resume") && more[2]!.args.includes("--no-session-persistence"));
});

test("a long full-arm transcript goes in over several turns of one saved session, the last asking for the question", async () => {
  const { transcriptTurns, TURN_CHARS, MORE_ASK, TRANSCRIPT_ASK } = await import("../src/claude-cli.ts");
  const log = useFake();
  const chat = (i: number) => `### Chat on 2024/0${i}/01 (Mon) 00:00\nuser: ${"word ".repeat(TURN_CHARS / 10)}`;
  const prefix = ["Past chats:", chat(1), chat(2), chat(3)].join("\n\n");
  const turns = transcriptTurns(prefix);
  assert.ok(turns.length >= 2 && turns.every((t) => t.length <= TURN_CHARS) && turns.join("") === prefix);
  const model = new ClaudeCliModel();
  await model.complete(req({ messages: [{ role: "user", content: `${prefix}\n\nWhen did I start?` }], cachePrefix: prefix }));
  const calls = log();
  assert.equal(calls.length, turns.length + 1);
  const id = calls[0]!.args[calls[0]!.args.indexOf("--session-id") + 1];
  for (const [i, c] of calls.slice(0, -1).entries()) {
    assert.ok(!c.args.includes("--no-session-persistence") && !c.args.includes("--fork-session"), "ingest turns are saved, not forked");
    if (i) assert.equal(c.args[c.args.indexOf("--resume") + 1], id);
    assert.ok(c.stdin.endsWith(i === turns.length - 1 ? TRANSCRIPT_ASK : MORE_ASK));
  }
  const q = calls.at(-1)!;
  assert.ok(q.args.includes("--fork-session") && q.args[q.args.indexOf("--resume") + 1] === id);
  assert.ok(q.stdin.endsWith("When did I start?"));
});

test("a stream-json run counts the tool calls the model made (a search, then the answer)", async () => {
  const { parseResult } = await import("../src/claude-cli.ts");
  const lines = [
    { type: "assistant", message: { content: [{ type: "tool_use", name: "mcp__beep__search_history", input: { query: "sprint" } }] } },
    { type: "user", message: { content: [{ type: "tool_result", content: "…" }] } },
    { type: "assistant", message: { content: [{ type: "text", text: "March 29." }] } },
    { type: "result", subtype: "success", result: "March 29.", session_id: "s", usage: {}, total_cost_usd: 0 },
  ];
  const r = parseResult(lines.map((l) => JSON.stringify(l)).join("\n"));
  assert.equal(r.toolUses, 1);
  assert.equal(r.text, "March 29.");
  assert.equal(parseResult(JSON.stringify(lines.at(-1))).toolUses, 0, "plain json output has no stream to count");
});

test("the full arm's transcript is cut only where a chat or a message starts, and the turns are the transcript byte for byte", async () => {
  const { transcriptTurns } = await import("../src/claude-cli.ts");
  const reply = "assistant: Here's a plan:\n\n1. **First** step\n\n2. **Second** step\n";
  const chat = (d: string, n: number) => `### Chat on ${d}\n${`user: question\n${reply}`.repeat(n)}\n`;
  const text = `Past chats:\n\n${chat("2024/03/15", 3)}${chat("2024/04/01", 3)}${chat("2024/05/01", 12)}`;
  const max = chat("2024/03/15", 3).length + 20;
  const turns = transcriptTurns(text, max);
  assert.equal(turns.join(""), text);
  // Whole chats while they fit; the big one is cut between messages, never inside a reply's list.
  assert.ok(turns[1]!.startsWith("### Chat on 2024/04/01"));
  for (const t of turns.slice(1)) assert.match(t, /^(### Chat on |user: |assistant: )/);
  assert.ok(turns.every((t) => !/^\d\. /.test(t)));
  assert.ok(turns.length > 3 && turns.every((t) => t.length <= max));
  // One message longer than a turn stays whole.
  assert.deepEqual(transcriptTurns(`### Chat on x\nuser: ${"y".repeat(50)}`, 10), [`### Chat on x\nuser: ${"y".repeat(50)}`]);
});

test("a resumed call counts what it added, not Claude Code's running total (the 100K check's own numbers)", async () => {
  const { since } = await import("../src/claude-cli.ts");
  const at = (write: number, read: number, cost: number) => ({ usage: { input: 0, output: 50, cacheRead: read, cacheWrite: 0, cacheWrite1h: write }, cost, reportedCost: cost });
  const turn3 = at(294_000, 340_000, 3);
  const fork = at(294_000, 634_000, 3.1);
  assert.deepEqual(since(fork, turn3).usage, { input: 0, output: 0, cacheRead: 294_000, cacheWrite: 0, cacheWrite1h: 0 });
  assert.ok(Math.abs(since(fork, turn3).cost - 0.1) < 1e-9);
  // A Claude Code that reports the call alone (smaller than before): kept as is.
  assert.equal(since(at(1000, 0, 0.01), turn3).usage.cacheWrite1h, 1000);
  assert.equal(since(fork).cost, 3.1);
});
