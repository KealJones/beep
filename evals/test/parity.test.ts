// The eval reader is sent what the web chat sends for the same question: the same system text, the same tools in the
// same order (web search and fetch as stand-ins, the one listed gap), and the same messages.
import { test } from "node:test";
import assert from "node:assert/strict";
import { NO_FILES, PROFILES, toolDefs, type LogTurn, type Session } from "@beep/core";
import { fileURLToPath } from "node:url";
import { dayLabel, sendTurn } from "@beep/web/chat";
import { firstMessages, readerSystem, runArm, today } from "../src/arms.ts";
import { badQueryQuestions } from "../src/bad-query.ts";
import { handQuestions, loadHandWritten, loadPicked } from "../src/real-chats.ts";
import { embedderFor } from "../src/embedder.ts";
import type { Question } from "../src/longmemeval.ts";
import type { ModelClient, ModelRequest, ModelResponse } from "../src/model.ts";
import { emptyDisk, notInEval, READER_TOOLS, runReaderTool } from "../src/tools.ts";

const now = new Date(2026, 10, 26, 12);
const day = (d: number, user: string, assistant: string): Session => {
  const id = dayLabel(new Date(2026, 10, d, 12));
  return { id, date: id, turns: [{ role: "user", content: user }, { role: "assistant", content: assistant }] };
};
const sessions = [
  day(18, "From now on, always give me distances in kilometers.", "Will do."),
  day(19, "Thinking about repainting the kitchen green.", "Sage green works well with wood."),
  day(20, "My dog Biscuit hates the vacuum.", "Poor Biscuit."),
];
// The question's date is the day the web chat sends the message on.
const question: Question = {
  id: "q",
  type: "single-session-user",
  question: "Does Biscuit still hate the vacuum?",
  date: dayLabel(now),
  answer: "yes",
  abstention: false,
  sessions,
  evidence: { sessions: [sessions[2]!.id], turns: [] },
};

class Capture implements ModelClient {
  reqs: ModelRequest[] = [];
  async complete(req: ModelRequest): Promise<ModelResponse> {
    this.reqs.push(req);
    return { text: "ok", toolCalls: [], content: [{ type: "text", text: "ok" }], usage: { input: 1, output: 1 }, latencyMs: 0 };
  }
}

test("the web chat and the packet arm send the same system text, tools and messages for the same question", async () => {
  const reader = "claude-haiku-5-5";
  const bodies: any[] = [];
  const fetch = (async (_u: string, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)));
    return new Response(JSON.stringify({ content: [{ type: "text", text: "ok" }], stop_reason: "end_turn" }), { status: 200 });
  }) as unknown as typeof globalThis.fetch;
  const [log, extra] = appHistory(question);
  await sendTurn(log, question.question, { ...extra, apiKey: "k", model: reader, now, fetch, embed: embedderFor(PROFILES.claude) });
  const app = bodies[0];

  const model = new Capture();
  await runArm("packet", question, { model, reader, profile: PROFILES.claude });
  // The look-back reads the history first (core's lookBackRequest, which the app sends as is); the reader's call is what's compared.
  const evalReq = model.reqs.find((r) => r.purpose === "reader")!;

  assert.equal(evalReq.system, app.system[0].text);
  assert.deepEqual(evalReq.tools!.map((t) => t.name), app.tools.map((t: { name: string }) => t.name));
  // bash, search_history and search_files are the app's definitions as they are; only the server tools are stand-ins.
  const server = toolDefs(reader).filter((t) => "type" in t).map((t) => t.name);
  assert.deepEqual(server, ["web_search", "web_fetch"]);
  evalReq.tools!.forEach((t, i) => (server.includes(t.name) ? assert.ok("input_schema" in t && !("type" in t)) : assert.deepEqual(t, app.tools[i])));
  assert.deepEqual(JSON.parse(JSON.stringify(evalReq.messages)), app.messages);
});

test("the reader's tools: search_history searches, the shell runs on an empty disk with no network, web tools aren't here", async () => {
  let disk: ReturnType<typeof emptyDisk> | undefined;
  const ctx = { lookups: () => ({ search: (q: string) => `searched ${q}` }), disk: () => (disk ??= emptyDisk()), profile: PROFILES.claude };
  const run = (name: string, input: Record<string, unknown>) => runReaderTool(name, input, ctx);
  assert.deepEqual(await run("search_history", { query: "dog" }), { output: "searched dog", isError: false });
  // read_registers goes through core's runLookup over the question's lookups, like search_history.
  assert.deepEqual(await runReaderTool("read_registers", {}, { ...ctx, lookups: () => ({ registers: () => "rules" }) }), { output: "rules", isError: false });
  assert.deepEqual(await run("web_search", { query: "dog" }), { output: notInEval("web_search"), isError: true });
  assert.deepEqual(await run("web_fetch", { url: "https://example.com" }), { output: notInEval("web_fetch"), isError: true });
  assert.equal((await run("search_files", { query: "buildPacket" })).output, NO_FILES);
  // The web chat's own shell: /home starts empty and keeps what's written for the rest of the question.
  assert.equal((await run("bash", { command: "ls /home" })).output, "(no output)");
  await run("bash", { command: "echo hi > /home/note.txt" });
  assert.equal((await run("bash", { command: "cat /home/note.txt" })).output, "hi\n");
  assert.match((await run("bash", { command: "echo '2*21' | bc" })).output, /^42/);
  assert.match((await run("bash", { command: "wiki dogs" })).output, /isn't available in this eval/);
  assert.match((await run("bash", { command: "gh pr list" })).output, /sign in to GitHub/);
  // The shell's search_history command reads the question's own history, not an empty one.
  assert.match((await run("bash", { command: "search_history dog" })).output, /^searched dog/);
  // Every tool the web chat offers, by name and in order (the web ones as stand-ins).
  assert.deepEqual(READER_TOOLS.map((t) => t.name), toolDefs("").map((t) => t.name));
});

// #30's checks on its real-chat fixture and a bad-query case, with #47's shared system prompt.
const FIXTURE = fileURLToPath(new URL("../sets/real-chats/fixture", import.meta.url));

/**
 * The question's history as the web app gets it. A real-chat replay is a turn log with times, so it goes in as the
 * app's log. LongMemEval's turns have no times, which no log turn lacks: they go in the way the app passes history
 * without times (side threads), as searchable sessions that are never current, which is what the packet arm does.
 */
function appHistory(q: Question): [LogTurn[], { extraSessions?: Session[] }] {
  if (!q.asked) return [[], { extraSessions: structuredClone(q.sessions) }];
  const log = q.sessions.flatMap((s) => s.turns.map((t, i) => ({ id: t.id!, at: t.at!, role: t.role, content: t.content, ...(t.role === "assistant" && s.turns[i - 1]?.role === "user" ? { re: s.turns[i - 1]!.id! } : {}) })));
  return [log, {}];
}

/** What the web app sends for the question's message at the question's time (else at noon on its day), from a fake fetch. */
async function appRequest(q: Question, packetAs?: "tools"): Promise<{ system: string; messages: unknown[] }> {
  const [y, m, d] = today(q).slice(0, 10).split("/").map(Number);
  let body: { system: { text: string }[]; messages: unknown[] } | undefined;
  const fetch = (async (_url: string, init: RequestInit) => {
    body = JSON.parse(String(init.body));
    return new Response(JSON.stringify({ content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } }), { status: 200 });
  }) as unknown as typeof globalThis.fetch;
  const [log, extra] = appHistory(q);
  await sendTurn(log, q.question, { ...extra, apiKey: "k", model: "claude-haiku-5-5", now: q.asked ? new Date(q.asked) : new Date(y!, m! - 1, d!, 12), fetch, embed: embedderFor(PROFILES.claude), ...(packetAs ? { packetAs } : {}) });
  return { system: body!.system[0]!.text, messages: body!.messages };
}

async function assertSame(q: Question, packetAs?: "tools") {
  const app = await appRequest(q, packetAs);
  const evals = firstMessages("packet", q, packetAs ? { ...PROFILES.claude, packetAs } : PROFILES.claude);
  assert.deepEqual(JSON.parse(JSON.stringify(evals.messages)), app.messages, q.id);
  // The same system prompt in both, day line included (#47's systemPrompt, #30's day label).
  assert.equal(app.system, readerSystem(q, READER_TOOLS, PROFILES.claude));
}

test("on every real-chat fixture question, the packet arm sends the web app's messages", async () => {
  const qs = handQuestions(loadPicked(FIXTURE), loadHandWritten(FIXTURE));
  // Asked at a turn's time, so the current session's turns ride along raw in both.
  assert.ok(qs.every((q) => q.asked));
  for (const q of qs) await assertSame(q);
});

test("on a bad-query case, the bad prefetched query is the one the web app runs", async () => {
  const filler = (i: number): Session => ({ id: `2023/04/${String(i + 1).padStart(2, "0")} (Sat)`, date: `2023/04/${String(i + 1).padStart(2, "0")} (Sat)`, turns: [{ role: "user", content: `garden bed ${i}: tomatoes and basil` }, { role: "assistant", content: `Bed ${i}: six hours of sun. ${"Water deeply. ".repeat(20)}` }] });
  const original: Question = {
    id: "q1",
    type: "single-session-user",
    question: "What play did I attend at the community theater?",
    date: "2023/05/30 (Tue) 23:40",
    answer: "The Glass Menagerie",
    abstention: false,
    sessions: [...Array.from({ length: 10 }, (_, i) => filler(i)), { id: "2023/04/20 (Thu)", date: "2023/04/20 (Thu)", turns: [{ role: "user", content: "The play I attended at the community theater was The Glass Menagerie." }, { role: "assistant", content: "A classic!" }] }],
    evidence: { sessions: ["2023/04/20 (Thu)"], turns: ["2023/04/20 (Thu)#0"] },
  };
  const [bad] = badQueryQuestions([original], [{ id: "vague", question: "q1", kind: "vague", message: "what was the name of that show again?" }], false);
  await assertSame(bad!);
  // The query only shows as a call in the packet-tools form (#49 made the block the default).
  await assertSame(bad!, "tools");
  assert.match(JSON.stringify((await appRequest(bad!, "tools")).messages), /"input":\{"query":"what was the name of that show again\?"\}/);
});
