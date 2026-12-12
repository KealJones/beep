// The Claude Code arms (evals/beam/session.ts) against the fake `claude`: what each step runs, how a session is forked
// per question, how costs come apart from Claude Code's running totals, and the search server cc-search gets.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkPrefill, prefillCount, readSession, restoresTotals, runSessions, sessionFile, stepOf } from "../beam/session.ts";
import { searchServer } from "../beam/search-mcp.ts";
import { parseResult } from "../src/claude-cli.ts";
import { CONVERSATION, useFake } from "./fake-claude.ts";

function data(): string {
  const file = join(mkdtempSync(join(tmpdir(), "beam-data-")), "100K.jsonl");
  writeFileSync(file, JSON.stringify(CONVERSATION) + "\n");
  return file;
}
const opts = (file: string, more = {}) => ({ split: "100K", data: file, arms: ["cc-autocompact", "cc-automemory", "cc-search"] as const, model: "claude-opus-5-5", out: mkdtempSync(join(tmpdir(), "beam-out-")), bin: "claude", log: () => {}, ...more });

test("a dry run prints every command and runs nothing", async () => {
  const log = useFake();
  const lines: string[] = [];
  const code = await runSessions({ ...opts(data()), arms: ["cc-autocompact", "cc-automemory", "cc-search"], judgeModel: "claude-sonnet-5-5", dryRun: true, log: (l) => lines.push(l) });
  assert.equal(code, 0);
  assert.equal(log().length, 0);
  const text = lines.join("\n");
  assert.match(text, /Conversation 7: 2 sessions, ~\d+ tokens of transcript/);
  assert.match(text, /--session-id '<uuid>' --output-format stream-json --verbose < chat 1 of 2/);
  assert.match(text, /cc-search, 4 times: .*--fork-session --output-format stream-json --verbose --mcp-config/);
  assert.match(text, /nothing was run or spent/);
});

test("ingest makes one session per arm group, then each question runs on its own fork, judged by BEAM's rubric", async () => {
  const log = useFake();
  // Compacts once the session's text passes a few hundred characters, so detection has something to find.
  process.env.FAKE_CLAUDE_COMPACT_AT = "300";
  const o = opts(data());
  const code = await runSessions({ ...o, arms: ["cc-autocompact", "cc-automemory", "cc-search"], judgeModel: "claude-sonnet-5-5" });
  delete process.env.FAKE_CLAUDE_COMPACT_AT;
  assert.equal(code, 0);
  const calls = log();
  const ingest = calls.filter((c) => c.args.includes("stream-json") && !c.args.includes("--fork-session"));
  // Three ingests (autocompact, automemory, and cc-search's own, with the search tool from the first chat), two BEAM sessions each.
  assert.equal(ingest.length, 6);
  const [first, second] = ingest.filter((c) => c.args.includes("") && !c.args.includes("--mcp-config")); // --tools "": the autocompact group
  assert.ok(first!.args.includes("--session-id"));
  assert.equal(second!.args[second!.args.indexOf("--resume") + 1], first!.args[first!.args.indexOf("--session-id") + 1]);
  assert.match(first!.stdin, /^Our chat on 2024\/03\/15 \(Fri\) 00:00 \(1 of 2\):\n\nuser: My first sprint ends on March 29\./);
  assert.ok(!first!.stdin.includes("->->"));
  assert.equal(first!.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY, "1");
  const memory = ingest.find((c) => c.args.includes("Read,Write,Edit"))!;
  assert.equal(memory.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY, "0");
  assert.match(memory.args[memory.args.indexOf("--settings") + 1]!, /autoMemoryDirectory/);

  const questions = calls.filter((c) => c.args.includes("--fork-session"));
  assert.equal(questions.length, 12);
  assert.ok(questions.every((c) => c.args.includes("--resume") && c.args[c.args.indexOf("--output-format") + 1] === "stream-json"));
  const search = questions.filter((c) => c.args.includes("--mcp-config"));
  assert.equal(search.length, 4);
  assert.match(search[0]!.args[search[0]!.args.indexOf("--mcp-config") + 1]!, /search-mcp\.ts/);
  assert.equal(search[0]!.args[search[0]!.args.indexOf("--allowedTools") + 1], "mcp__beep__search_history");
  // cc-search asks on its own session, ingested with the same tool list, so its questions can read the prompt cache.
  const searchIngest = ingest.filter((c) => c.args.includes("--mcp-config"));
  assert.equal(searchIngest.length, 2);
  assert.equal(searchIngest[0]!.args[searchIngest[0]!.args.indexOf("--mcp-config") + 1], search[0]!.args[search[0]!.args.indexOf("--mcp-config") + 1]);
  const searchSession = searchIngest[0]!.args[searchIngest[0]!.args.indexOf("--session-id") + 1];
  assert.notEqual(searchSession, first!.args[first!.args.indexOf("--session-id") + 1]);
  assert.ok(search.every((c) => c.args[c.args.indexOf("--resume") + 1] === searchSession));
  assert.ok(search.every((c) => c.args.filter((a) => a === "--mcp-config").length === 1), "the search flags once, not twice");
  assert.equal(questions[0]!.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS, "4000");
  assert.equal(ingest[0]!.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS, undefined, "no cap on ingest, where compaction summaries are written");
  assert.match(questions[0]!.stdin, /^Today is 2024\/04\/05 \(Fri\)\.\n\nWhen does my first sprint end\?/);

  const answers = readFileSync(join(o.out, "answers.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  assert.equal(answers.length, 12);
  assert.ok(answers.every((a) => a.answer === "Denver" && a.score === 0.5 && a.accounting === "delta"));
  // A question's cost is its own share, not the session's running total.
  const steps = readFileSync(join(o.out, "7", "autocompact", "ingest.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  assert.ok(answers[0].calls[0].cost < steps.reduce((a: number, s: { cost: number }) => a + s.cost, 0) + answers[0].calls[0].cost);
  assert.ok(steps.every((s: { accounting: string; cost: number }) => s.accounting === "delta" && s.cost > 0));
  // The second chat pushed the fake past its threshold: seen in the stream and in the session file.
  assert.equal(steps[1].compactionsInStream, 1);
  assert.equal(steps[1].compactionsInFile, 1);
  const ingested = JSON.parse(readFileSync(join(o.out, "7", "automemory", "ingested.json"), "utf8"));
  assert.equal(ingested.memoryFiles, 0);
  assert.match(readFileSync(join(o.out, "summary.md"), "utf8"), /\| cc-search \| 4 \| 50\.0% \|/);

  // Run again: everything is done, so nothing new runs.
  const before = log().length;
  assert.equal(await runSessions({ ...o, arms: ["cc-autocompact", "cc-automemory", "cc-search"], judgeModel: "claude-sonnet-5-5" }), 0);
  assert.equal(log().length, before);
});

test("prefill writes the first sessions by hand and feeds the rest live", async () => {
  const log = useFake();
  const o = opts(data());
  const sessions = (await import("../src/beam.ts")).beamSessions(CONVERSATION);
  assert.equal(prefillCount(sessions, 1), 0);
  assert.equal(prefillCount(sessions, 10_000_000), 2);
  const n = prefillCount(sessions, 160);
  assert.equal(n, 1);
  assert.equal(await runSessions({ ...o, arms: ["cc-autocompact"], prefillUnder: 160 }), 0);
  const ingest = log().filter((c) => c.args.includes("stream-json") && !c.args.includes("--fork-session"));
  // Only the second chat went in live, resuming the hand-written session.
  assert.equal(ingest.length, 1);
  assert.ok(ingest[0]!.args.includes("--resume"));
  const state = JSON.parse(readFileSync(join(o.out, "7", "autocompact", "state.json"), "utf8"));
  assert.equal(state.prefilled, 1);
  const file = sessionFile(state.cwd, state.sessionId);
  assert.ok(existsSync(file));
  const records = readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  assert.deepEqual(records.slice(0, 2).map((r) => [r.type, r.parentUuid === null]), [["user", true], ["assistant", false]]);
  assert.equal(records[1].parentUuid, records[0].uuid);
});

test("--check-prefill asks a hand-written session for its planted fact", async () => {
  const log = useFake();
  assert.equal(await checkPrefill({ model: "claude-opus-5-5", bin: "claude", log: () => {} }), 0);
  assert.equal(log().length, 1);
});

test("costs come apart from Claude Code's running totals, and fall back when nothing was restored", () => {
  const r = (input: number, cost: number) => parseResult(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "", session_id: "s", total_cost_usd: cost, modelUsage: { "claude-opus-5-5": { inputTokens: input, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: cost } } }));
  const before = { usage: { input: 1000, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0 }, cost: 0.004, reportedCost: 0.004 };
  const d = stepOf(r(1500, 0.006), before, true);
  assert.equal(d.accounting, "delta");
  assert.equal(d.usage.input, 500);
  assert.equal(stepOf(r(200, 0.001), before, true).accounting, "raw");
  assert.equal(restoresTotals("2.1.334 (Claude Code)"), true);
  assert.equal(restoresTotals("2.1.200 (Claude Code)"), false);
});

test("a session file's compactions and tool calls are counted", () => {
  const file = join(mkdtempSync(join(tmpdir(), "sess-")), "s.jsonl");
  writeFileSync(file, [{ type: "user" }, { type: "system", subtype: "compact_boundary" }, { type: "user", isCompactSummary: true }, { type: "assistant", message: { content: [{ type: "tool_use" }, { type: "text" }] } }].map((l) => JSON.stringify(l)).join("\n"));
  assert.deepEqual(readSession(file), { compactions: 1, toolUses: 1, lines: 4 });
  assert.deepEqual(readSession(undefined), { compactions: 0, toolUses: 0, lines: 0 });
});

test("the search server speaks MCP and runs Beep's search_history over the conversation", async () => {
  const handle = searchServer(data(), "7");
  assert.equal((await handle({ id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } }) as { result: { serverInfo: { name: string } } }).result.serverInfo.name, "beep");
  assert.equal(await handle({ method: "notifications/initialized" }), undefined);
  const list = await handle({ id: 2, method: "tools/list" }) as { result: { tools: { name: string; inputSchema: unknown }[] } };
  assert.deepEqual(list.result.tools.map((t) => t.name), ["search_history"]);
  const found = await handle({ id: 3, method: "tools/call", params: { name: "search_history", arguments: { query: "dashboard API response time" } } }) as { result: { content: { text: string }[]; isError: boolean } };
  assert.equal(found.result.isError, false);
  assert.match(found.result.content[0]!.text, /250ms/);
  assert.equal((await handle({ id: 4, method: "nope" }) as { error: { code: number } }).error.code, -32601);
});

test("cc-automemory keeps Claude Code's own prompt and adds ours; the other arms replace it", async () => {
  const { baseArgs } = await import("../beam/session.ts");
  const o = { model: "claude-opus-5-5", autocompact: undefined };
  assert.ok(baseArgs(o, "automemory", "/s.txt", "/mem").includes("--append-system-prompt-file"));
  assert.ok(!baseArgs(o, "automemory", "/s.txt", "/mem").includes("--system-prompt-file"));
  assert.ok(baseArgs(o, "autocompact", "/s.txt").includes("--system-prompt-file"));
});

test("compactions are counted from the context shrinking when Claude Code's records show none (500K, conversation 3's real ingest)", async () => {
  const { contextDrops } = await import("../beam/session.ts");
  const k = (n: number) => ({ input: 3, cacheRead: n * 1000 - 3 });
  // cc-autocompact on 500K conversation 3, chat by chat: one compaction, after the sixth chat.
  assert.equal(contextDrops([67, 136, 203, 281, 349, 416, 127, 195, 249, 317].map(k)), 1);
  // Conversation 7's: two.
  assert.equal(contextDrops([127, 201, 282, 385, 478, 211, 330, 422, 199, 293].map(k)), 2);
  // An auto-memory chat that just wrote fewer files (722K to 509K summed over its calls) isn't one; 804K to 198K is.
  assert.equal(contextDrops([582, 722, 509, 804, 198].map(k)), 1);
  assert.equal(contextDrops([]), 0);
});

test("LongMemEval: each question gets its own ingest of its own history, then one fork for the question", async () => {
  const log = useFake();
  const fixture = new URL("../sets/should-be-empty/fixture-haystack.json", import.meta.url).pathname;
  const o = { ...opts(fixture), split: "longmemeval", conversations: ["fx-trip", "fx-dog"] };
  assert.equal(await runSessions({ ...o, arms: ["cc-automemory"], judgeModel: "claude-sonnet-5-5" }), 0);
  const calls = log();
  const ingest = calls.filter((c) => c.args.includes("stream-json") && !c.args.includes("--fork-session"));
  assert.equal(ingest.length, 8); // two questions, four sessions each
  assert.equal(new Set(ingest.map((c) => c.args[c.args.indexOf(c.args.includes("--session-id") ? "--session-id" : "--resume") + 1])).size, 2);
  assert.equal(calls.filter((c) => c.args.includes("--fork-session")).length, 2);
  const answers = readFileSync(join(o.out, "answers.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(answers.map((a) => a.questionId).sort(), ["fx-dog", "fx-trip"]);
});
