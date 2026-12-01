// The eval reader is sent what the web chat sends for the same question: the same system text, the same tools in the
// same order (web search and fetch as stand-ins, the one listed gap), and the same messages.
import { test } from "node:test";
import assert from "node:assert/strict";
import { NO_FILES, PROFILES, toolDefs, type Session } from "@beep/core";
import { dayLabel, sendTurn } from "@beep/web/src/chat.ts";
import { runArm } from "../src/arms.ts";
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
  await sendTurn(structuredClone(sessions), question.question, { apiKey: "k", model: reader, now, fetch, embed: embedderFor(PROFILES.claude) });
  const app = bodies[0];

  const model = new Capture();
  await runArm("packet", question, { model, reader, profile: PROFILES.claude });
  const evalReq = model.reqs[0]!;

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
  // Every tool the web chat offers, by name and in order (the web ones as stand-ins).
  assert.deepEqual(READER_TOOLS.map((t) => t.name), toolDefs("").map((t) => t.name));
});
