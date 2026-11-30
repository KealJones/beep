// The packet arm is the web chat's prompt (lookups as real tool calls) and a valid Messages API request, and each
// ablation differs from `packet` only in the part it leaves out.
import { test } from "node:test";
import assert from "node:assert/strict";
import type Anthropic from "@anthropic-ai/sdk";
import { buildPacket, messagePrompt, PREFETCH_ID, PREFETCH_NOTE, PROFILES, searchHistory, sessionTime, topicSystem, TRUST_NOTE, type Session } from "@beep/core";
import type { Question } from "../src/longmemeval.ts";
import { firstMessages, SYSTEM } from "../src/arms.ts";
import { embedderFor } from "../src/embedder.ts";
import { EstimatingModel } from "../src/estimate.ts";
import type { ModelRequest, ModelResponse } from "../src/model.ts";
import { runEval } from "../src/run.ts";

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

test("packet: the packet's search is a real search_history call after the question, and running it again gives the same text", () => {
  const packet = buildPacket({ history: question.sessions, message: question.question, profile });
  const { messages, contextTokens, search } = firstMessages("packet", question, profile);
  assertValidRequest(messages);
  assert.deepEqual(messages.map((m) => m.role), ["user", "user", "assistant", "user"]);
  const [head, asked, call, result] = messages;
  // The block keeps the notice and rules, not the search output, and says a search already ran.
  assert.equal(head!.content, `<packet>\n${packet.head}\n\n${PREFETCH_NOTE}\n</packet>`);
  assert.match(text(head!), /Standing rules/);
  assert.doesNotMatch(text(head!), /Retrieved history|Denver/);
  assert.equal(asked!.content, `Current date: ${question.date}\n\n${question.question}`);
  assert.deepEqual(call!.content, [{ type: "tool_use", id: PREFETCH_ID, name: "search_history", input: { query: question.question } }]);
  const output = ((result!.content as Anthropic.ContentBlockParam[])[0] as Anthropic.ToolResultBlockParam).content;
  assert.match(String(output), /Denver/);
  // The reader's own call with the same query gets the same text, from the same search the plain tool runs.
  assert.equal(search!(question.question), output);
  assert.equal(searchHistory(question.sessions, question.question, profile, embedderFor(profile)), output);
  assert.ok(contextTokens > 0);
});

test("packet: a closed gate makes no call, and a search that finds nothing shows the tool's own empty result", () => {
  const thanks = firstMessages("packet", { ...question, question: "thanks!!" }, profile).messages;
  assert.ok(!JSON.stringify(thanks).includes("tool_use"));
  const nothing = firstMessages("packet", { ...question, question: "zyxwv qwertyuiop?" }, profile).messages;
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

test("every packet reader request stays valid through search rounds; with no searches it falls back to the block", async () => {
  for (const maxToolRounds of [2, 0]) {
    const model = new Capture(true);
    const [answer] = await runEval([question], { model, arms: ["packet"], reader: "claude-haiku-5-5", judgeModel: "claude-opus-5-5", profile: { ...profile, maxToolRounds }, concurrency: 1 });
    assert.ok(!answer!.error, answer!.error);
    const readers = model.reqs.filter((r) => r.purpose === "reader");
    assert.equal(readers.length, maxToolRounds + 1);
    for (const r of readers) {
      assertValidRequest(r.messages);
      // A tool_use in the history needs the tool defined, even when the reader may only answer. With no searches at
      // all the model has no tool, so the search stays in the block and there's no call to define it for.
      if (maxToolRounds) assert.equal(r.tools?.[0]?.name, "search_history");
      else assert.ok(!r.tools && !JSON.stringify(r.messages).includes("tool_use"));
    }
    if (maxToolRounds) assert.equal(readers.at(-1)!.toolChoice, "none");
    // The estimate's searches use the question, not the packet head.
    if (maxToolRounds) assert.match(JSON.stringify(readers[1]!.messages), /"query":"Current date: [^"]*Where is my sister moving\?"/);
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
  for (const r of readers) assert.equal(r.system, topicSystem(SYSTEM, profile), "every arm, the same system prompt");
  assert.match(text(readers[0]!.messages[0]!), /Topic list \(area \/ thread\):\nOther areas: family/);
  // The judge reads the stripped answer.
  const judge = model.reqs.find((r) => r.purpose === "judge")!;
  assert.doesNotMatch(JSON.stringify(judge.messages), /<topics>/);
  // The same list the web chat would send for this history at the question's date.
  const app = messagePrompt({ system: SYSTEM, history: tagged.sessions, message: tagged.question, profile, embed: embedderFor(profile), topics: { now: sessionTime({ id: tagged.date }) } });
  assert.equal(text(readers[0]!.messages[0]!), text(app.prompt.messages[0]!));
});

test("the eval packet arm sends the app's welcome back after a long gap, timed from the newest session", () => {
  // A history whose last tagged thread is still active at the question's date, with a status line.
  const sessions = question.sessions.map((s) => (s.id === "a" ? { ...s, date: "2023/05/27 (Sat) 09:00", turns: [{ ...s.turns[0]!, topics: ["family / sister move: moving to Denver next month"] }, s.turns[1]!] } : s));
  const tagged: Question = { ...question, sessions };
  const [msg] = firstMessages("packet", tagged, profile).messages;
  assert.match(text(msg!), /Welcome back: the user's last message was 3 days ago\.[\s\S]*- family \/ sister move: moving to Denver next month/);
  const app = messagePrompt({ system: SYSTEM, history: sessions, message: tagged.question, profile, embed: embedderFor(profile), topics: { now: sessionTime({ id: tagged.date }), welcome: { lastAt: sessionTime(sessions.at(-1)!) } } });
  assert.equal(text(msg!), text(app.prompt.messages[0]!), "the same packet the web chat sends when its last message was then");
});
