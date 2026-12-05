// The packet arm is the web chat's prompt (lookups inside the <packet> block) and a valid Messages API request, and each
// ablation differs from `packet` only in the part it changes or leaves out.
import { test } from "node:test";
import assert from "node:assert/strict";
import type Anthropic from "@anthropic-ai/sdk";
import { buildPacket, LAST_ROUND_NOTE, messagePrompt, NO_FILES, PREFETCH_ID, PREFETCH_NOTE, PROFILES, recall, RECALL_HINT, searchHistory, sessionTime, TRUST_NOTE, type Session } from "@beep/core";
import type { Question } from "../src/longmemeval.ts";
import { ARMS, askedAt, DEFAULT_ARMS, firstMessages, readerSystem } from "../src/arms.ts";
import { embedderFor } from "../src/embedder.ts";
import { EstimatingModel } from "../src/estimate.ts";
import type { ModelRequest, ModelResponse } from "../src/model.ts";
import { runEval } from "../src/run.ts";
import { READER_TOOLS } from "../src/tools.ts";

const filler = (i: number): Session => ({
  id: `f${i}`,
  date: `2023/04/${String(i + 1).padStart(2, "0")} (Sat) 10:00`,
  turns: [
    { role: "user", content: `can you help me plan a garden bed, number ${i}? thinking tomatoes and basil` },
    { role: "assistant", content: `Sure. Bed ${i}: tomatoes need six hours of sun. ${"Water deeply twice a week. ".repeat(20)}` },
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
    { id: "r", date: "2023/03/01 (Wed) 09:00", turns: [{ role: "user", content: "From now on, always give me distances in kilometers." }, { role: "assistant", content: "Will do." }] },
    ...Array.from({ length: 10 }, (_, i) => filler(i)),
    { id: "a", date: "2023/04/20 (Thu) 09:00", turns: [{ role: "user", content: "my sister is moving to Denver next month" }, { role: "assistant", content: "Exciting news for her!" }] },
  ],
  evidence: { sessions: ["a"], turns: ["a#0"] },
};

const profile = { ...PROFILES.claude, switchAt: 500 };
const text = (m: Anthropic.MessageParam) => (typeof m.content === "string" ? m.content : m.content.map((b) => (b.type === "text" ? b.text : "")).join(""));

/**
 * The Messages API's rules: user first, and each tool_result answers a tool_use in the turn just before it, results
 * first. Back-to-back turns from one role are joined first, as the API does.
 */
function assertValidRequest(sent: Anthropic.MessageParam[]) {
  const blocks = (c: Anthropic.MessageParam["content"]) => (typeof c === "string" ? [{ type: "text" as const, text: c }] : c);
  const messages: Anthropic.MessageParam[] = [];
  for (const m of sent) {
    const last = messages.at(-1);
    if (last?.role === m.role) messages[messages.length - 1] = { role: m.role, content: [...blocks(last.content), ...blocks(m.content)] } as Anthropic.MessageParam;
    else messages.push(m);
  }
  assert.equal(messages[0]!.role, "user");
  messages.forEach((m, i) => {
    if (i) assert.notEqual(m.role, messages[i - 1]!.role, `turn ${i} repeats a role`);
    const blocks = typeof m.content === "string" ? [] : m.content;
    const uses = blocks.flatMap((b) => (b.type === "tool_use" ? [b.id] : []));
    if (uses.length) assert.equal(m.role, "assistant");
    const prev = messages[i - 1];
    const asked = prev && typeof prev.content !== "string" ? prev.content.flatMap((b) => (b.type === "tool_use" ? [b.id] : [])) : [];
    const answered = blocks.flatMap((b) => (b.type === "tool_result" ? [b.tool_use_id] : []));
    assert.deepEqual(answered.sort(), asked.sort(), `turn ${i}: every tool_use is answered in the next turn and no tool_result stands alone`);
    assert.ok(blocks.slice(0, answered.length).every((b) => b.type === "tool_result"), "tool_results come first");
  });
}

test("packet: the packet's search sits in the <packet> block ahead of the question, with no call", () => {
  const packet = buildPacket({ history: question.sessions, message: question.question, profile, embed: embedderFor(profile) });
  const { messages, contextTokens } = firstMessages("packet", question, profile);
  assertValidRequest(messages);
  assert.deepEqual(messages.map((m) => m.role), ["user", "user"]);
  const [head, asked] = messages;
  assert.equal(head!.content, `<packet>\n${packet.text}\n</packet>`);
  assert.match(text(head!), /Standing rules[\s\S]*Retrieved history[\s\S]*Denver/);
  assert.doesNotMatch(text(head!), new RegExp(PREFETCH_NOTE.slice(0, 30)));
  // The date is in the system prompt's "Today is" line, as in the web chat.
  assert.equal(asked!.content, question.question);
  assert.ok(!JSON.stringify(messages).includes("tool_use"));
  assert.ok(contextTokens > 0);
});

test("packet-tools: the packet's search is a real search_history call after the question, and running it again gives the same text", () => {
  const tools = { ...profile, packetAs: "tools" as const };
  const packet = buildPacket({ history: question.sessions, message: question.question, profile: tools, embed: embedderFor(profile) });
  const { messages, contextTokens, lookups } = firstMessages("packet-tools", question, profile);
  assertValidRequest(messages);
  assert.deepEqual(messages.map((m) => m.role), ["user", "user", "assistant", "user"]);
  const [head, asked, call, result] = messages;
  // The block keeps the notice and rules, not the search output, and says a search already ran.
  assert.equal(head!.content, `<packet>\n${packet.head}\n\n${PREFETCH_NOTE}\n</packet>`);
  assert.match(text(head!), /Standing rules/);
  assert.doesNotMatch(text(head!), /Retrieved history|Denver/);
  // The date is in the system prompt, where the web chat puts today's (#47), as the day alone (#30); the message is the question alone.
  assert.equal(asked!.content, question.question);
  assert.match(readerSystem(question, READER_TOOLS, profile), /\n\nToday is 2023\/05\/30 \(Tue\)\.(\n\n|$)/);
  assert.deepEqual(call!.content, [{ type: "tool_use", id: PREFETCH_ID, name: "search_history", input: { query: question.question } }]);
  const output = ((result!.content as Anthropic.ContentBlockParam[])[0] as Anthropic.ToolResultBlockParam).content;
  assert.match(String(output), /Denver/);
  // The reader's own call with the same query gets the same text, from the same search the plain tool runs.
  assert.equal(lookups!.search(question.question), output);
  assert.equal(searchHistory(question.sessions, question.question, tools, embedderFor(tools)), output);
  assert.ok(contextTokens > 0);
});

test("packet-tools: a closed gate makes no call, and a search that finds nothing shows the tool's own empty result", () => {
  const thanks = firstMessages("packet-tools", { ...question, question: "thanks!!" }, profile).messages;
  assert.ok(!JSON.stringify(thanks).includes("tool_use"));
  const nothing = firstMessages("packet-tools", { ...question, question: "zyxwv qwertyuiop?" }, profile).messages;
  assertValidRequest(nothing);
  assert.equal(((nothing.at(-1)!.content as Anthropic.ContentBlockParam[])[0] as Anthropic.ToolResultBlockParam).content, "No matches.");
});

class Capture extends EstimatingModel {
  reqs: ModelRequest[] = [];
  override async complete(req: ModelRequest): Promise<ModelResponse> {
    this.reqs.push(req);
    // Unique ids, as the API gives.
    const res = await super.complete(req);
    const id = `toolu_${this.reqs.length}`;
    return { ...res, toolCalls: res.toolCalls.map((t) => ({ ...t, id })), content: res.content.map((b) => (b.type === "tool_use" ? { ...b, id } : b)) };
  }
}

test("every packet reader request stays valid through search rounds, block or tools; with no searches it falls back to the block", async () => {
  for (const arm of ["packet", "packet-tools"] as const) {
    for (const maxToolRounds of [2, 0]) {
      const model = new Capture(true);
      const [answer] = await runEval([question], { model, arms: [arm], reader: "claude-haiku-5-5", judgeModel: "claude-opus-5-5", profile: { ...profile, maxToolRounds }, concurrency: 1 });
      assert.ok(!answer!.error, answer!.error);
      const readers = model.reqs.filter((r) => r.purpose === "reader");
      assert.equal(readers.length, maxToolRounds + 1);
      for (const r of readers) {
        assertValidRequest(r.messages);
        // A tool_use in the history needs the tool defined, even when the reader may only answer. With no searches at
        // all the model has no tool, so the search stays in the block and there's no call to define it for.
        if (maxToolRounds) assert.deepEqual(r.tools, READER_TOOLS);
        else assert.ok(!r.tools && !JSON.stringify(r.messages).includes("tool_use"));
        // The web chat's system prompt for what's offered: with no tools, it mentions none.
        assert.equal(r.system, readerSystem(question, maxToolRounds ? READER_TOOLS : [], profile));
        assert.equal(/tools/.test(r.system), maxToolRounds > 0);
      }
      if (maxToolRounds) assert.equal(readers.at(-1)!.toolChoice, "none");
      // The forced last round, and only it, ends with core's last-round note, which asks for the answer.
      const ends = readers.map((r) => JSON.stringify(r.messages.at(-1)!.content).endsWith(JSON.stringify({ type: "text", text: LAST_ROUND_NOTE }) + "]"));
      assert.deepEqual(ends, readers.map((_, i) => Boolean(maxToolRounds) && i === readers.length - 1));
      // The estimate's searches use the question, not the packet head.
      if (maxToolRounds) assert.match(JSON.stringify(readers[1]!.messages), /"query":"Where is my sister moving\?"/);
    }
  }
});

test("packet-notrust and packet-norules differ from packet only in the part they leave out", () => {
  // claude has the trust note off (as in the web chat), so turn it on to see packet-notrust drop it.
  const trusting = { ...profile, trustNote: true };
  const packetText = text(firstMessages("packet", question, trusting).messages[0]!);
  const notrust = text(firstMessages("packet-notrust", question, trusting).messages[0]!);
  const norules = text(firstMessages("packet-norules", question, trusting).messages[0]!);
  assert.ok(packetText.includes(TRUST_NOTE(true)) && packetText.includes("Standing rules"));
  assert.equal(notrust, packetText.replace(`\n${TRUST_NOTE(true)}`, ""));
  assert.equal(norules, packetText.replace(/\n\nStanding rules from the user, word for word:\n- "[^\n]*/, ""));
  // Everything after the first message (the question) is the same.
  for (const arm of ["packet-notrust", "packet-norules"] as const) assert.deepEqual(firstMessages(arm, question, trusting).messages.slice(1), firstMessages("packet", question, trusting).messages.slice(1));
});

class EmptyOnce extends EstimatingModel {
  reqs: ModelRequest[] = [];
  override async complete(req: ModelRequest): Promise<ModelResponse> {
    this.reqs.push(req);
    const res = await super.complete(req);
    if (req.purpose === "reader" && this.reqs.filter((r) => r.purpose === "reader").length === 1) return { ...res, text: "", toolCalls: [], content: [] };
    return res;
  }
}

test("the eval reader retries an empty answer once with tools off and the last-round note, like the web chat", async () => {
  const model = new EmptyOnce(true);
  const [answer] = await runEval([question], { model, arms: ["packet"], reader: "claude-haiku-5-5", judgeModel: "claude-opus-5-5", profile, concurrency: 1 });
  assert.ok(!answer!.error, answer!.error);
  const readers = model.reqs.filter((r) => r.purpose === "reader");
  assert.equal(readers.length, 2);
  assert.equal(readers[1]!.toolChoice, "none");
  assert.match(JSON.stringify(readers[1]!.messages.at(-1)), /No more tool calls this turn/);
});

test("the packet arm reads the question's date as the time it was asked", () => {
  assert.deepEqual(askedAt({ date: "2023/05/30 (Tue) 23:40" }), new Date(Date.UTC(2023, 4, 30, 23, 40)));
  assert.equal(askedAt({ date: "someday" }), undefined);
  assert.deepEqual(askedAt({ date: "someday", asked: "2026-03-09T07:40:12.345Z" }), new Date("2026-03-09T07:40:12.345Z"));
});

/** Calls search_files once, then answers. */
class FileSearcher extends EstimatingModel {
  reqs: ModelRequest[] = [];
  override async complete(req: ModelRequest): Promise<ModelResponse> {
    this.reqs.push(req);
    const res = await super.complete(req);
    if (req.purpose !== "reader" || this.reqs.filter((r) => r.purpose === "reader").length > 1) return res;
    const tool = { id: "toolu_files", name: "search_files", input: { query: "where do we handle retries" } };
    return { ...res, text: "", toolCalls: [tool], content: [{ type: "tool_use", ...tool }] };
  }
}

test("the eval reader gets the web chat's search_files, and with no files it says so", async () => {
  const model = new FileSearcher(false);
  const [answer] = await runEval([question], { model, arms: ["bare"], reader: "claude-haiku-5-5", judgeModel: "claude-opus-5-5", profile, concurrency: 1 });
  assert.ok(!answer!.error, answer!.error);
  const readers = model.reqs.filter((r) => r.purpose === "reader");
  // The web chat's tool list (#47's shared definitions), with search_files in it.
  assert.deepEqual(readers[0]!.tools, READER_TOOLS);
  assert.ok(READER_TOOLS.some((t) => t.name === "search_files") && !READER_TOOLS.some((t) => t.name === "find_code"));
  const result = readers[1]!.messages.at(-1)!.content as { type: string; tool_use_id: string; content: string }[];
  assert.deepEqual(result, [{ type: "tool_result", tool_use_id: "toolu_files", content: NO_FILES }]);
});

class RemembersOnce extends EstimatingModel {
  reqs: ModelRequest[] = [];
  override async complete(req: ModelRequest): Promise<ModelResponse> {
    this.reqs.push(req);
    const res = await super.complete(req);
    if (req.purpose !== "reader" || this.reqs.filter((r) => r.purpose === "reader").length > 1) return res;
    const call = { type: "tool_use" as const, id: "toolu_r", name: "remember", input: { topic: "sister", value: "moving to Denver" } };
    return { ...res, text: "", toolCalls: [{ id: call.id, name: call.name, input: call.input }], content: [call] as never };
  }
}

test("the eval reader is offered core's remember tool, as the web chat is, and a call gets core's reply", async () => {
  const model = new RemembersOnce(true);
  const [answer] = await runEval([question], { model, arms: ["packet"], reader: "claude-haiku-5-5", judgeModel: "claude-opus-5-5", profile, concurrency: 1 });
  assert.ok(!answer!.error, answer!.error);
  const readers = model.reqs.filter((r) => r.purpose === "reader");
  // The web chat's tool list (#47's shared definitions), with remember in it.
  assert.deepEqual(readers[0]!.tools, READER_TOOLS);
  assert.ok(READER_TOOLS.some((t) => t.name === "remember"));
  assert.deepEqual(readers[1]!.messages.at(-1)!.content, [{ type: "tool_result", tool_use_id: "toolu_r", content: "Saved: sister: moving to Denver" }]);
});

class Recaller extends EstimatingModel {
  reqs: ModelRequest[] = [];
  override async complete(req: ModelRequest): Promise<ModelResponse> {
    this.reqs.push(req);
    const first = req.purpose === "reader" && this.reqs.filter((r) => r.purpose === "reader").length === 1;
    if (!first) return super.complete(req);
    const call = { id: "toolu_recall", name: "recall", input: { gaps: ["where the sister is moving", "distance units"] } };
    return { text: "", toolCalls: [call], content: [{ type: "tool_use", ...call }], usage: { input: 1, output: 1 }, latencyMs: 0 };
  }
}

test("the eval reader gets core's recall tool beside search_history, and each gap runs through the question's own search", async () => {
  for (const arm of ["packet", "bare"] as const) {
    const model = new Recaller(false);
    const [answer] = await runEval([question], { model, arms: [arm], reader: "claude-haiku-5-5", judgeModel: "claude-opus-5-5", profile, concurrency: 1 });
    assert.ok(!answer!.error, answer!.error);
    const readers = model.reqs.filter((r) => r.purpose === "reader");
    // The web chat's tool list (#47's shared definitions), with recall beside search_history.
    assert.deepEqual(readers[0]!.tools, READER_TOOLS);
    assert.deepEqual(READER_TOOLS.map((t) => t.name).slice(1, 3), ["search_history", "recall"]);
    assertValidRequest(readers[1]!.messages);
    const result = (readers[1]!.messages.at(-1)!.content as Anthropic.ToolResultBlockParam[])[0]!;
    assert.equal(result.tool_use_id, "toolu_recall");
    const search = firstMessages(arm, question, profile).lookups?.search ?? ((q: string, n = profile.searchResults) => searchHistory(question.sessions, q, { ...profile, searchResults: n }, embedderFor(profile)));
    assert.equal(result.content, recall(search, ["where the sister is moving", "distance units"], profile.searchResults));
    assert.match(String(result.content), /^Gap: where the sister is moving\n[\s\S]*Denver[\s\S]*\n\nGap: distance units\n[\s\S]*kilometers/);
    // The hint to call it is behind recallHint, off in the shipped profiles as in the web chat, and the same notice either way.
    assert.ok(!JSON.stringify(readers[0]!.messages).includes(RECALL_HINT), arm);
    assert.ok(JSON.stringify(firstMessages(arm, question, { ...profile, recallHint: true }).messages).includes(RECALL_HINT), arm);
  }
});

class Tags extends EstimatingModel {
  reqs: ModelRequest[] = [];
  override async complete(req: ModelRequest): Promise<ModelResponse> {
    this.reqs.push(req);
    const res = await super.complete(req);
    if (req.purpose !== "reader") return res;
    const text = "Denver.\n<topics>family / sister move</topics>";
    return { ...res, text, toolCalls: [], content: [{ type: "text", text }] };
  }
}

test("the eval reader gets the app's topics note and topic list, and its topics line comes off before judging", async () => {
  // A history whose user turns were tagged, as the web chat saves them.
  const tagged: Question = { ...question, sessions: question.sessions.map((s) => (s.id === "a" ? { ...s, turns: [{ ...s.turns[0]!, topics: ["family / sister move"] }, s.turns[1]!] } : s)) };
  const model = new Tags(false);
  const [answer] = await runEval([tagged], { model, arms: ["packet", "bare"], reader: "claude-haiku-5-5", judgeModel: "claude-opus-5-5", profile, concurrency: 1 });
  assert.ok(!answer!.error, answer!.error);
  assert.equal(answer!.answer, "Denver.");
  const readers = model.reqs.filter((r) => r.purpose === "reader");
  for (const r of readers) assert.equal(r.system, readerSystem(tagged, READER_TOOLS, profile), "every arm, the same system prompt, with the topics note");
  assert.match(readers[0]!.system!, /<topics>area \/ thread/);
  assert.match(text(readers[0]!.messages[0]!), /Topic list \(area \/ thread\):\nOther areas: family/);
  // The judge reads the stripped answer.
  const judge = model.reqs.find((r) => r.purpose === "judge")!;
  assert.doesNotMatch(JSON.stringify(judge.messages), /<topics>/);
  // The same list the web chat would send for this history at the question's date.
  const app = messagePrompt({ system: "", history: tagged.sessions, message: tagged.question, profile, embed: embedderFor(profile), topics: { now: sessionTime({ id: tagged.date }) } });
  assert.equal(text(readers[0]!.messages[0]!), text(app.prompt.messages[0]!));
});

test("the eval packet arm sends the app's welcome back after a long gap, timed from the newest session", () => {
  // A history whose last tagged thread is still active at the question's date, with a status line.
  const sessions = question.sessions.map((s) => (s.id === "a" ? { ...s, date: "2023/05/27 (Sat) 09:00", turns: [{ ...s.turns[0]!, topics: ["family / sister move: moving to Denver next month"] }, s.turns[1]!] } : s));
  const tagged: Question = { ...question, sessions };
  const [msg] = firstMessages("packet", tagged, profile).messages;
  assert.match(text(msg!), /Welcome back: the user's last message was 3 days ago\.[\s\S]*- family \/ sister move: moving to Denver next month/);
  const app = messagePrompt({ system: "", history: sessions, message: tagged.question, profile, embed: embedderFor(profile), topics: { now: sessionTime({ id: tagged.date }), welcome: { lastAt: sessionTime(sessions.at(-1)!) } } });
  assert.equal(text(msg!), text(app.prompt.messages[0]!), "the same packet the web chat sends when its last message was then");
});

test("packet-noabout and packet-notools are labeled ablations of packet", () => {
  assert.ok(ARMS.includes("packet-noabout") && ARMS.includes("packet-nosequence") && ARMS.includes("packet-notools"));
  assert.ok(!DEFAULT_ARMS.includes("packet-noabout") && !DEFAULT_ARMS.includes("packet-notools"));
});

test("LoCoMo dates read into the LongMemEval shape", async () => {
  const { locomoDate } = await import("../src/locomo.ts");
  assert.equal(locomoDate("1:56 pm on 8 May, 2023"), "2023/05/08 (Mon) 13:56");
  assert.equal(locomoDate("12:05 am on 1 January, 2024"), "2024/01/01 (Mon) 00:05");
  assert.throws(() => locomoDate("sometime in May"));
});

test("a subagent answer can be a tool call", async () => {
  const { mkdtempSync, readdirSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { SubagentModel } = await import("../src/subagent.ts");
  const dir = mkdtempSync(join(tmpdir(), "sub-"));
  const model = new SubagentModel(dir);
  const req = { model: "m", system: "s", messages: [{ role: "user" as const, content: "q" }], maxTokens: 10, purpose: "reader" as const, tools: [{ name: "search_history", description: "d", input_schema: { type: "object" as const, properties: {} } }] };
  await assert.rejects(model.complete(req), /waiting/);
  const [name] = readdirSync(join(dir, "pending"));
  writeFileSync(join(dir, "answers", name!), '<tool_call>{"name": "search_history", "input": {"query": "sister"}}</tool_call>');
  const res = await model.complete(req);
  assert.equal(res.toolCalls[0]?.name, "search_history");
  assert.deepEqual(res.toolCalls[0]?.input, { query: "sister" });
});

test("the full arm gets Opus 5.5's 1M window, other readers the 200K one", async () => {
  const { fullTokensFor, FULL_TOKENS, FULL_TOKENS_1M } = await import("../src/arms.ts");
  assert.equal(fullTokensFor("claude-opus-5-5"), FULL_TOKENS_1M);
  assert.equal(fullTokensFor("claude-haiku-5-5"), FULL_TOKENS);
});
