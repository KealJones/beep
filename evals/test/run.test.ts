// The whole harness with a stand-in model: what each arm's reader actually gets to see decides its score.
import { test } from "node:test";
import assert from "node:assert/strict";
import { estimateTokens, LOOKUP_TOOLS, PROFILES, turnLookups, type Session } from "@beep/core";
import type { Question } from "../src/longmemeval.ts";
import { AnthropicModel, BilledError, type ModelClient, type ModelRequest, type ModelResponse } from "../src/model.ts";
import { MAX_OUTPUT, readerSystem } from "../src/arms.ts";
import { READER_TOOLS } from "../src/tools.ts";
import { bootstrap, pairedTable, runEval, summarize, writeSummary, type Answer } from "../src/run.ts";
import { EstimatingModel } from "../src/estimate.ts";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const filler = (i: number): Session => ({
  id: `f${i}`,
  date: `2023/04/${String(i + 1).padStart(2, "0")} (Sat) 10:00`,
  turns: [
    { role: "user", content: `can you help me plan a garden bed, number ${i}? thinking tomatoes and basil` },
    { role: "assistant", content: `Sure. Bed ${i}: tomatoes need six hours of sun, basil likes the same spot. ${"Water deeply twice a week. ".repeat(20)}` },
  ],
});

const question: Question = {
  id: "q1",
  type: "single-session-user",
  question: "Where is my sister moving?",
  date: "2023/05/30 (Tue) 23:40",
  answer: "Denver",
  abstention: false,
  sessions: [
    ...Array.from({ length: 10 }, (_, i) => filler(i)),
    { id: "answer_9c1e_1", date: "2023/04/20 (Thu) 09:00", turns: [{ role: "user", content: "my sister is moving to Denver next month" }, { role: "assistant", content: "Exciting news for her!" }] },
    ...Array.from({ length: 10 }, (_, i) => filler(i + 10)),
  ],
  evidence: { sessions: ["answer_9c1e_1"], turns: ["answer_9c1e_1#0"] },
};

const allText = (req: ModelRequest) => JSON.stringify(req.messages);

/** A reader that knows only what is in front of it, and searches when it can and doesn't know. */
class StandIn implements ModelClient {
  calls: ModelRequest[] = [];
  failReader: boolean;
  failJudge: boolean;
  cutOff: boolean;
  constructor(failReader = false, { failJudge = false, cutOff = false } = {}) {
    this.failReader = failReader;
    this.failJudge = failJudge;
    this.cutOff = cutOff;
  }
  async complete(req: ModelRequest): Promise<ModelResponse> {
    this.calls.push(req);
    // Billed by what was actually sent, so token and cost comparisons between arms mean something.
    const input = estimateTokens(req.system + allText(req));
    const reply = (text: string): ModelResponse => ({ text, toolCalls: [], content: [{ type: "text", text }], usage: { input, output: 10 }, latencyMs: 1 });
    if (req.purpose === "judge" && this.failJudge) throw new BilledError("judge cut off", { input, output: req.maxTokens }, 1);
    if (req.purpose === "reader" && this.cutOff) throw new BilledError("reader cut off", { input, output: req.maxTokens }, 1);
    if (req.purpose === "judge") {
      const prompt = String(req.messages[0]!.content);
      const response = prompt.split("Model Response:")[1] ?? "";
      return reply(response.includes("Denver") ? "yes" : "no");
    }
    if (req.purpose === "summarizer") return reply(allText(req).match(/[^"\\]*moving[^"\\]*/)?.[0] ?? "Gardening chats.");
    if (this.failReader) throw new Error("overloaded");
    if (allText(req).includes("Denver")) return reply("Your sister is moving to Denver.");
    // Like the real API, tool_choice none means no tool call.
    if (req.tools && req.toolChoice !== "none") {
      const tool = { id: "t1", name: "search_history", input: { query: "sister moving" } };
      return { text: "", toolCalls: [tool], content: [{ type: "tool_use", ...tool }], usage: { input, output: 10 }, latencyMs: 1 };
    }
    return reply("I don't know.");
  }
}

const opts = (model: ModelClient) => ({
  model,
  reader: "claude-haiku-5-5",
  judgeModel: "claude-opus-5-5",
  // A short switch point and compaction threshold so this small history still takes the packet and compaction paths.
  profile: { ...PROFILES.claude, switchAt: 500, compactAt: 1500, maxToolRounds: 2 },
  concurrency: 2,
  arms: ["full", "compaction", "compaction-search", "packet", "bare"] as const,
});

test("each arm is scored on what its reader saw, and the packet sees far less than the full history", async () => {
  const model = new StandIn();
  const answers = await runEval([question], { ...opts(model), arms: [...opts(model).arms] });
  const rows = summarize(answers, [...opts(model).arms]);
  const row = (arm: string) => rows.find((r) => r.arm === arm)!;
  for (const arm of opts(model).arms) assert.equal(row(arm).accuracy, 1, `${arm} should find Denver`);
  assert.equal(row("packet").toolCallsPerQuestion, 0, "the packet already held the fact");
  assert.equal(row("bare").toolCallsPerQuestion, 1, "with no packet the reader had to search");
  assert.ok(row("packet").readerInputTokens < row("full").readerInputTokens / 5);
  assert.ok(row("bare").readerInputTokens > row("bare").contextTokens * 5, "reader input counts the search results too, not just the first context");
  const compaction = answers.find((a) => a.arm === "compaction")!;
  const summaries = compaction.calls.filter((c) => c.purpose === "summarizer");
  assert.ok(summaries.length > 0 && summaries.every((c) => c.cost > 0), "the summaries are paid for");
  assert.ok(row("compaction").totalCost >= summaries.reduce((a, c) => a + c.cost, 0), "and billed to compaction");
});

test("the judge sees the reader's answer, not the reference answer twice", async () => {
  const model = new StandIn();
  await runEval([question], { ...opts(model), arms: ["full"] });
  const judged = model.calls.filter((c) => c.purpose === "judge").map((c) => String(c.messages[0]!.content));
  assert.equal(judged.length, 1);
  assert.match(judged[0]!, /Model Response: Your sister is moving to Denver\./);
});

test("no arm's reader ever sees evidence labels or chat ids, which in the benchmark name the answer chats", async () => {
  const model = new StandIn();
  await runEval([question], { ...opts(model), arms: [...opts(model).arms] });
  for (const c of model.calls.filter((c) => c.purpose !== "judge")) assert.doesNotMatch(allText(c), /answer_9c1e|answer_session|has_answer/);
});

test("a failed call counts as a wrong answer and is kept, never dropped, with what it already cost", async () => {
  const answers = await runEval([question], { ...opts(new StandIn(true)), arms: ["packet", "compaction"] });
  const rows = summarize(answers, ["packet", "compaction"]);
  for (const r of rows) {
    assert.equal(r.questions, 1);
    assert.equal(r.accuracy, 0);
    assert.equal(r.errors, 1);
  }
  const compaction = answers.find((a) => a.arm === "compaction")!;
  assert.ok(compaction.calls.some((c) => c.purpose === "summarizer"), "summaries paid for before the reader failed still count");
  assert.ok(rows[1]!.totalCost > 0);
});

test("every arm but classic compaction gets the web chat's tools, and once searches run out it can only answer", async () => {
  const model = new StandIn();
  for (const arm of ["full", "compaction-search", "packet", "bare"] as const) {
    model.calls = [];
    await runEval([question], { ...opts(model), arms: [arm] });
    const readers = model.calls.filter((c) => c.purpose === "reader");
    // runTurn (#37) hands over its own copy of the list, so the tools are compared by value.
    assert.ok(readers.every((c) => JSON.stringify(c.tools) === JSON.stringify(READER_TOOLS) && c.system === readerSystem(question, READER_TOOLS, PROFILES.claude)), `${arm} reads with the web chat's tools and prompt`);
    // core's lookup tools are in it (search_files too, though LongMemEval has no files).
    assert.ok(readers.every((c) => LOOKUP_TOOLS.every((t) => c.tools!.some((r) => r.name === t.name))), `${arm} gets core's lookup tools`);
  }
  model.calls = [];
  await runEval([question], { ...opts(model), arms: ["compaction"] });
  assert.ok(model.calls.filter((c) => c.purpose === "reader").every((c) => !c.tools && c.system === readerSystem(question, [], PROFILES.claude)), "classic compaction has only its summary, and a prompt that names no tools");

  // A reader that never stops searching: the last round keeps the tool defined but allows no more calls.
  const greedy = new (class extends StandIn {
    async complete(req: ModelRequest): Promise<ModelResponse> {
      if (req.purpose === "reader" && req.toolChoice !== "none") {
        this.calls.push(req);
        const tool = { id: `t${this.calls.length}`, name: "search_history", input: { query: "nothing useful" } };
        return { text: "", toolCalls: [tool], content: [{ type: "tool_use", ...tool }], usage: { input: 100, output: 10 }, latencyMs: 1 };
      }
      return super.complete(req);
    }
  })();
  const [answer] = await runEval([question], { ...opts(greedy), arms: ["bare"] });
  const last = greedy.calls.filter((c) => c.purpose === "reader").at(-1)!;
  assert.equal(answer!.toolCalls, 2, "it searched as many times as the profile allows");
  assert.equal(last.toolChoice, "none");
  assert.deepEqual(last.tools, READER_TOOLS);
  assert.equal(answer!.error, undefined);
});

test("a reader's read_registers and resolve_reference calls get core's text for the question", async () => {
  for (const arm of ["packet", "bare"] as const) {
    const results: unknown[] = [];
    const reader = new (class extends StandIn {
      async complete(req: ModelRequest): Promise<ModelResponse> {
        if (req.purpose === "reader" && !req.messages.some((m) => JSON.stringify(m.content).includes('"r1"'))) {
          this.calls.push(req);
          const calls = [
            { id: "r1", name: "read_registers", input: { kind: "rules" } },
            { id: "r2", name: "resolve_reference", input: { message: "go" } },
          ];
          return { text: "", toolCalls: calls, content: calls.map((c) => ({ type: "tool_use" as const, ...c })), usage: { input: 100, output: 10 }, latencyMs: 1 };
        }
        if (req.purpose === "reader") results.push(req.messages.at(-1)!.content);
        return super.complete(req);
      }
    })();
    await runEval([question], { ...opts(reader), arms: [arm] });
    const core = turnLookups({ history: question.sessions, message: question.question, profile: opts(reader).profile });
    assert.deepEqual(results[0], [
      { type: "tool_result", tool_use_id: "r1", content: core.registers("rules") },
      { type: "tool_result", tool_use_id: "r2", content: core.resolve("go") },
    ], arm);
  }
});

test("without tools, an arm only knows what its context holds: bare can't answer, the packet can", async () => {
  const model = new StandIn();
  const noTools = { ...opts(model), profile: { ...opts(model).profile, maxToolRounds: 0 }, arms: ["packet", "bare"] as ("packet" | "bare")[] };
  const answers = await runEval([question], noTools);
  assert.equal(answers.find((a) => a.arm === "packet")!.pass, true);
  assert.equal(answers.find((a) => a.arm === "bare")!.pass, false);
  assert.match(pairedTable(answers, ["packet", "bare"]), /\| packet \| 1 \| \+100\.0 \|/);
});

test("repeats are each judged, and a question repeated counts once in the interval", async () => {
  const model = new StandIn();
  const answers = await runEval([question], { ...opts(model), arms: ["packet"], repeats: 3 });
  assert.deepEqual(answers.map((a) => a.repeat).sort(), [0, 1, 2]);
  assert.equal(model.calls.filter((c) => c.purpose === "judge").length, 3);
  assert.deepEqual(summarize(answers, ["packet"])[0]!.ci, [1, 1]);
});

test("the bootstrap interval is wide on a few questions and narrows with more", () => {
  const few = new Map(Array.from({ length: 10 }, (_, i) => [`q${i}`, i < 7 ? 1 : 0]));
  const many = new Map(Array.from({ length: 400 }, (_, i) => [`q${i}`, i % 10 < 7 ? 1 : 0]));
  const [lo, hi] = bootstrap(few);
  const [lo2, hi2] = bootstrap(many);
  assert.ok(lo <= 0.7 && hi >= 0.7 && hi - lo > 0.4);
  assert.ok(lo2 <= 0.7 && hi2 >= 0.7 && hi2 - lo2 < 0.1);
});


test("a question counts once in the interval however many times it was repeated", () => {
  const a = (questionId: string, repeat: number, pass: boolean) =>
    ({ questionId, repeat, pass, arm: "packet", type: "t", answer: "", calls: [], contextTokens: 0, toolCalls: 0, judgeReply: "" }) as Answer;
  const answers = [0, 1, 2].flatMap((r) => [a("q1", r, true), a("q2", r, false)]);
  // Two questions, one right and one wrong: resampling two values can land on all-wrong or all-right.
  // Counted as six separate answers, the interval would be far narrower.
  assert.deepEqual(summarize(answers, ["packet"])[0]!.ci, [0, 1]);
});

test("a cut-off reader answer is an error that keeps what the cut-off call cost", async () => {
  const answers = await runEval([question], { ...opts(new StandIn(false, { cutOff: true })), arms: ["packet"] });
  const [a] = answers;
  assert.ok(a!.error);
  const reader = a!.calls.filter((c) => c.purpose === "reader");
  assert.equal(reader.length, 1);
  assert.equal(reader[0]!.output, opts(new StandIn()).profile.answerTokens, "the billed output of the failed call is counted");
  assert.ok(reader[0]!.cost > 0);
});

test("a judge failure keeps the reader's answer and everything already paid for", async () => {
  const [a] = await runEval([question], { ...opts(new StandIn(false, { failJudge: true })), arms: ["packet"] });
  assert.match(a!.answer, /Denver/);
  assert.ok(a!.error);
  assert.equal(a!.pass, false);
  assert.deepEqual(a!.calls.map((c) => c.purpose).filter((p) => p !== "look-back"), ["reader", "judge"]);
});

test("every arm's reader gets the app's answer cap (the profile's), and the summarizer and judge the generous one", async () => {
  for (const profile of [opts(new StandIn()).profile, { ...opts(new StandIn()).profile, answerTokens: 600 }]) {
    const model = new StandIn();
    await runEval([question], { ...opts(model), profile, arms: [...opts(model).arms] });
    assert.ok(model.calls.length > 10);
    const readers = model.calls.filter((c) => c.purpose === "reader");
    assert.ok(readers.length >= opts(model).arms.length);
    assert.ok(readers.every((c) => c.maxTokens === profile.answerTokens));
    assert.ok(model.calls.filter((c) => c.purpose === "summarizer" || c.purpose === "judge").every((c) => c.maxTokens === MAX_OUTPUT));
  }
});

test("both compaction arms read one shared summary, so they differ only in the search tool", async () => {
  const model = new StandIn();
  const answers = await runEval([question], { ...opts(model), arms: ["compaction", "compaction-search"] });
  const summaries = model.calls.filter((c) => c.purpose === "summarizer");
  const perArm = answers.map((a) => a.calls.filter((c) => c.purpose === "summarizer").length);
  assert.equal(perArm[0], summaries.length, "the summary was written once");
  assert.equal(perArm[0], perArm[1], "and each arm reports its cost");
  const firstContext = (tools: boolean) => JSON.stringify(model.calls.find((c) => c.purpose === "reader" && !!c.tools === tools)!.messages[0]);
  // The searching arm is also told, as the packet and bare arms are, that the tool reaches the cut history.
  assert.match(firstContext(true), /may leave details out\. The search_history tool can reach all of it\./);
  assert.equal(firstContext(false), firstContext(true).replace(" The search_history tool can reach all of it.", ""));
  const rows = summarize(answers, ["compaction", "compaction-search"]);
  const summaryCost = answers[0]!.calls.filter((c) => c.purpose === "summarizer").reduce((t, c) => t + c.cost, 0);
  assert.ok(summaryCost > 0);
  assert.ok(Math.abs(rows[0]!.totalCost + rows[1]!.totalCost - (rows[0]!.costPerQuestion + rows[1]!.costPerQuestion + rows[0]!.judgeCostPerQuestion + rows[1]!.judgeCostPerQuestion - summaryCost)) < 1e-12, "each arm's own cost includes the summary, and the run total counts it once");
});

test("every arm that can search is told the tool reaches history it doesn't have in front of it", async () => {
  for (const arm of ["compaction-search", "packet", "bare"] as const) {
    const model = new StandIn();
    await runEval([question], { ...opts(model), arms: [arm] });
    const first = model.calls.find((c) => c.purpose === "reader")!;
    assert.match(JSON.stringify(first.messages[0]), /The search_history tool can reach all of it\./, arm);
  }
});

test("with no tools, no arm is told about a search tool it doesn't have", async () => {
  const model = new StandIn();
  const noTools = { ...opts(model), profile: { ...opts(model).profile, maxToolRounds: 0, trustNote: true } };
  await runEval([question], { ...noTools, arms: [...opts(model).arms] });
  const readers = model.calls.filter((c) => c.purpose === "reader");
  assert.ok(readers.length >= 5);
  for (const c of readers) assert.doesNotMatch(allText(c) + c.system, /search_history|use the tools|tools:|bash|web search/);
});

test("the API client turns a cut-off or refused answer into an error that carries the billed usage", async () => {
  for (const stop_reason of ["max_tokens", "refusal"]) {
    const client = { messages: { create: async () => ({ stop_reason, content: [{ type: "text", text: "partial" }], usage: { input_tokens: 1234, output_tokens: 16000 } }) } };
    const model = new AnthropicModel(client as never);
    await assert.rejects(
      model.complete({ model: "claude-haiku-5-5", system: "s", messages: [{ role: "user", content: "q" }], maxTokens: 16000, purpose: "reader" }),
      (err: unknown) => err instanceof BilledError && err.usage.input === 1234 && err.usage.output === 16000,
    );
  }
});

test("an arm's own cost leaves out the judge, which is the same job for every arm; the total still counts it", async () => {
  const model = new StandIn();
  const answers = await runEval([question], { ...opts(model), arms: ["packet"] });
  const [row] = summarize(answers, ["packet"]);
  const judge = answers[0]!.calls.filter((c) => c.purpose === "judge").reduce((a, c) => a + c.cost, 0);
  const all = answers[0]!.calls.reduce((a, c) => a + c.cost, 0);
  assert.ok(judge > 0);
  assert.ok(Math.abs(row!.judgeCostPerQuestion - judge) < 1e-12);
  assert.ok(Math.abs(row!.costPerQuestion - (all - judge)) < 1e-12);
  assert.ok(Math.abs(row!.totalCost - all) < 1e-12);
});

test("a run stops starting new answers once it has spent its cap", async () => {
  const model = new StandIn();
  const many = Array.from({ length: 6 }, (_, i) => ({ ...question, id: `q${i}` }));
  const answers = await runEval(many, { ...opts(model), arms: ["full"], concurrency: 1, maxCost: 1e-9 });
  assert.equal(answers.length, 1, "the first answer runs, then nothing new starts");
  const uncapped = await runEval(many, { ...opts(new StandIn()), arms: ["full"], concurrency: 1 });
  assert.equal(uncapped.length, 6);
});

test("a failed answer doesn't drag the packet-or-context column toward zero", () => {
  const ok = { questionId: "a", repeat: 0, pass: true, arm: "packet", type: "t", answer: "x", calls: [], contextTokens: 1000, toolCalls: 0, judgeReply: "yes" } as Answer;
  const failed = { ...ok, questionId: "b", pass: false, contextTokens: 0, error: "overloaded" } as Answer;
  const [row] = summarize([ok, failed], ["packet"]);
  assert.equal(row!.contextTokens, 1000);
  assert.equal(row!.accuracy, 0.5, "the failure still counts as wrong");
});

test("the paired table differences each question against itself, not against the other arm's average", () => {
  const make = (arm: Answer["arm"], questionId: string, pass: boolean) => ({ questionId, repeat: 0, pass, arm, type: "t", answer: "", calls: [], contextTokens: 0, toolCalls: 0, judgeReply: "" }) as Answer;
  const ids = Array.from({ length: 20 }, (_, i) => `q${i}`);
  // Same questions right and wrong on both arms: the true paired difference is exactly 0 on every question.
  const answers = ids.flatMap((id, i) => [make("packet", id, i % 2 === 0), make("bare", id, i % 2 === 0)]);
  const table = pairedTable(answers, ["packet", "bare"], "bare");
  assert.match(table, /\| packet \| 20 \| \+0\.0 \| \+0\.0 to \+0\.0 \|/);
});

test("the API client sends tool_choice none on the last round, so the model can't call the tool there", async () => {
  const sent: Record<string, unknown>[] = [];
  const client = { messages: { create: async (body: Record<string, unknown>) => (sent.push(body), { stop_reason: "end_turn", content: [{ type: "text", text: "ok" }], usage: { input_tokens: 1, output_tokens: 1 } }) } };
  const model = new AnthropicModel(client as never);
  const tools = [{ name: "search_history", description: "d", input_schema: { type: "object" as const, properties: {} } }];
  await model.complete({ model: "claude-haiku-5-5", system: "s", messages: [{ role: "user", content: "q" }], maxTokens: 10, purpose: "reader", tools, toolChoice: "none" });
  assert.deepEqual(sent[0]!.tool_choice, { type: "none" });
  assert.ok(Array.isArray(sent[0]!.tools), "the tool stays defined");
});

test("an empty answer, such as a tool call where only text was allowed, counts as an error, not a quiet wrong answer", async () => {
  const ignoresToolChoice = new (class extends StandIn {
    async complete(req: ModelRequest): Promise<ModelResponse> {
      if (req.purpose !== "reader") return super.complete(req);
      this.calls.push(req);
      const tool = { id: "t", name: "search_history", input: { query: "nothing useful" } };
      return { text: "", toolCalls: [tool], content: [{ type: "tool_use", ...tool }], usage: { input: 100, output: 10 }, latencyMs: 1 };
    }
  })();
  const [answer] = await runEval([question], { ...opts(ignoresToolChoice), arms: ["bare"] });
  assert.match(answer!.error ?? "", /Empty answer/);
  assert.equal(answer!.pass, false);
  assert.ok(answer!.calls.length > 0, "and what it cost is kept");
});

test("both compaction arms fold even a last chat bigger than compactAt, so a summary that keeps to its asked length keeps the context within compactAt", async () => {
  const model = new StandIn();
  const tight = { ...opts(model), profile: { ...opts(model).profile, compactAt: 200 } };
  const answers = await runEval([question], { ...tight, arms: ["compaction", "compaction-search"] });
  for (const a of answers) assert.ok(a.contextTokens <= 200 + 60, `${a.arm}: ${a.contextTokens} tokens`);
});

test("an answer lost to an API outage is left out of accuracy and the paired tables and counted apart, while the model's own failures still count as wrong", async () => {
  const outage = (purpose: ModelRequest["purpose"], status: number, name: string) =>
    new (class extends StandIn {
      async complete(req: ModelRequest): Promise<ModelResponse> {
        if (req.purpose === purpose) throw Object.assign(new Error(`${status} failed`), { status, name });
        return super.complete(req);
      }
    })();
  const two: Question = { ...question, id: "q2" };
  // A rate limit on the reader that outlasted the retries: packet answers both questions, bare loses one.
  const limited = new (class extends StandIn {
    async complete(req: ModelRequest): Promise<ModelResponse> {
      if (req.purpose === "reader" && !allText(req).includes("Denver") && req.toolChoice !== "none") throw Object.assign(new Error("429 rate limited"), { status: 429, name: "RateLimitError" });
      return super.complete(req);
    }
  })();
  const answers = await runEval([question, two], { ...opts(limited), arms: ["packet", "bare"], concurrency: 1 });
  const [packet, bare] = summarize(answers, ["packet", "bare"]);
  assert.equal(packet!.accuracy, 1);
  assert.equal(bare!.outages, 2, "bare's searches hit the limit");
  assert.equal(bare!.errors, 0);
  assert.match(pairedTable(answers, ["packet", "bare"], "bare"), /\| packet \| 0 \|/, "no question is paired against a lost answer");

  // An overloaded summarizer reaches both compaction arms through the shared summary, and both count it as an outage.
  const shared = await runEval([question], { ...opts(outage("summarizer", 529, "OverloadedError")), arms: ["compaction", "compaction-search"] });
  assert.deepEqual(shared.map((a) => a.outage), [true, true]);

  // A bad request is the harness's or the model's problem, not the API's: still a wrong answer.
  const [bad] = summarize(await runEval([question], { ...opts(outage("reader", 400, "BadRequestError")), arms: ["full"] }), ["full"]);
  assert.equal(bad!.errors, 1);
  assert.equal(bad!.outages, 0);
  assert.equal(bad!.accuracy, 0);
});

test("the compaction summary is asked to keep what the assistant recommended or answered, which some questions ask about", async () => {
  const model = new StandIn();
  await runEval([question], { ...opts(model), arms: ["compaction"] });
  const prompt = allText(model.calls.find((c) => c.purpose === "summarizer")!);
  assert.match(prompt, /what the assistant recommended, listed or answered/);
});

test("the API client allows one search per round, so the cost ceiling and the Searches column hold", async () => {
  const sent: Record<string, unknown>[] = [];
  const client = { messages: { create: async (body: Record<string, unknown>) => (sent.push(body), { stop_reason: "end_turn", content: [{ type: "text", text: "ok" }], usage: { input_tokens: 1, output_tokens: 1 } }) } };
  const tools = [{ name: "search_history", description: "d", input_schema: { type: "object" as const, properties: {} } }];
  await new AnthropicModel(client as never).complete({ model: "claude-haiku-5-5", system: "s", messages: [{ role: "user", content: "q" }], maxTokens: 10, purpose: "reader", tools, toolChoice: "auto" });
  assert.deepEqual(sent[0]!.tool_choice, { type: "auto", disable_parallel_tool_use: true });
});

test("tokens and cost per question leave out answers lost to an outage, so a cut-short answer doesn't make a big arm look cheap, while the run total keeps what was spent", async () => {
  const two: Question = { ...question, id: "q2" };
  const flaky = new (class extends StandIn {
    async complete(req: ModelRequest): Promise<ModelResponse> {
      if (req.purpose === "judge" && String(req.messages[0]!.content).includes("q2-marker")) throw Object.assign(new Error("529 overloaded"), { status: 529, name: "OverloadedError" });
      return super.complete(req);
    }
  })();
  const good = await runEval([question], { ...opts(new StandIn()), arms: ["full"] });
  const mixed = await runEval([question, { ...two, answer: "Denver q2-marker" }], { ...opts(flaky), arms: ["full"], concurrency: 1 });
  const [one] = summarize(good, ["full"]);
  const [both] = summarize(mixed, ["full"]);
  assert.equal(both!.outages, 1);
  assert.equal(both!.readerInputTokens, one!.readerInputTokens);
  assert.ok(Math.abs(both!.costPerQuestion - one!.costPerQuestion) < 1e-12);
  assert.ok(both!.totalCost > one!.totalCost, "the lost answer's reader calls still count in the total");
});

test("the written summary pairs every arm against bare and against packet", async () => {
  const model = new StandIn();
  const arms = ["packet", "bare", "full"] as const;
  const answers = await runEval([question], { ...opts(model), arms: [...arms] });
  const dir = mkdtempSync(join(tmpdir(), "summary-"));
  writeSummary(dir, summarize(answers, [...arms]), "# test", true, answers);
  const md = readFileSync(join(dir, "summary.md"), "utf8");
  assert.match(md, /Paired against bare/);
  assert.match(md, /Paired against packet/);
});

test("the estimate's floor never searches and its ceiling uses every search, so a real run lands between them", async () => {
  const run = (searches: boolean) => runEval([question], { ...opts(new EstimatingModel(searches)), arms: ["bare"] });
  const [floor] = summarize(await run(false), ["bare"]);
  const [ceiling] = summarize(await run(true), ["bare"]);
  assert.equal(floor!.errors + ceiling!.errors, 0, "an estimate with errors would refuse to run");
  assert.equal(floor!.toolCallsPerQuestion, 0);
  assert.equal(ceiling!.toolCallsPerQuestion, opts(new StandIn()).profile.maxToolRounds);
  assert.ok(ceiling!.readerInputTokens > floor!.readerInputTokens);
});

test("on the real claude profile the summary is asked for a length well under the output cap, so a cut-off doesn't sink both compaction arms", async () => {
  const model = new StandIn();
  const long: Question = { ...question, sessions: Array.from({ length: 300 }, (_, i) => filler(i)) };
  await runEval([long], { ...opts(model), profile: { ...PROFILES.claude }, arms: ["compaction"] });
  const asked = model.calls.filter((c) => c.purpose === "summarizer").map((c) => Number(/at most (\d+) words/.exec(allText(c))![1]));
  assert.ok(asked.length > 0);
  // Dense summaries run about 1.5 tokens a word; that still leaves room under the cap.
  for (const words of asked) assert.ok(words * 1.5 < MAX_OUTPUT * 0.75, `${words} words asked against a ${MAX_OUTPUT}-token cap`);
});

test("a judge verdict that is neither yes nor no is an error, with its cost kept, not a quiet fail", async () => {
  const vague = new (class extends StandIn {
    async complete(req: ModelRequest): Promise<ModelResponse> {
      if (req.purpose !== "judge") return super.complete(req);
      return { text: "The response is correct.", toolCalls: [], content: [{ type: "text", text: "x" }], usage: { input: 50, output: 5 }, latencyMs: 1 };
    }
  })();
  const [answer] = await runEval([question], { ...opts(vague), arms: ["full"] });
  assert.match(answer!.error ?? "", /Unclear verdict/);
  assert.ok(answer!.calls.some((c) => c.purpose === "judge" && c.cost > 0));
  assert.equal(answer!.answer, "Your sister is moving to Denver.", "the reader's answer is kept");
});

test("a refused key or a timeout is an outage, not a wrong answer", async () => {
  for (const status of [401, 408]) {
    const failing = new (class extends StandIn {
      async complete(req: ModelRequest): Promise<ModelResponse> {
        if (req.purpose === "reader") throw Object.assign(new Error(`${status}`), { status, name: "APIError" });
        return super.complete(req);
      }
    })();
    const [answer] = await runEval([question], { ...opts(failing), arms: ["full"] });
    assert.equal(answer!.outage, true, `status ${status}`);
  }
});

test("cost per question three ways: as billed, every prompt token uncached, every one a cache read", async () => {
  const { summarize } = await import("../src/run.ts");
  const call = { purpose: "reader" as const, model: "claude-opus-5-5", input: 2, output: 100, cacheRead: 1000, cacheWrite: 0, cacheWrite1h: 10_000, cost: 0, latencyMs: 0 };
  const [row] = summarize([{ questionId: "q", type: "t", arm: "packet", repeat: 0, answer: "a", calls: [call], contextTokens: 0, toolCalls: 0, chains: 0, queries: [], pass: true, judgeReply: "" }] as never, ["packet"]);
  // 11,002 prompt tokens and 100 out on Opus 5.5 ($4 in, $0.20 cache read, $20 out).
  assert.equal(row!.costUncached.toFixed(6), ((11_002 * 4 + 100 * 20) / 1e6).toFixed(6));
  assert.equal(row!.costAllCached.toFixed(6), ((11_002 * 0.2 + 100 * 20) / 1e6).toFixed(6));
});

test("the packet arms run the look-back once per history and share it, as one chat would", async () => {
  const model = new StandIn();
  const answers = await runEval([question], { ...opts(model), arms: ["packet", "packet-notools"] });
  const made = model.calls.filter((c) => c.purpose === "look-back");
  assert.equal(made.length, question.sessions.length, "one call per session, made once");
  const [first, second] = answers.map((a) => a.calls.filter((c) => c.purpose === "look-back"));
  assert.equal(first!.length, made.length);
  assert.ok(second!.every((c) => c.reused), "the second arm's copy counts as reused");
});
