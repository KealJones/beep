// The real-chat runner, on the committed synthetic fixture: questions replay a chat the way the web chat keeps it (a turn
// log split at 30-minute gaps, asked at the time of the turn it stands in for), the arms run on them, and nothing private is needed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { currentSession, estimateTokens, PROFILES, timeLabel, type Session } from "@beep/core";
import { firstMessages, FULL_TOKENS, runArm } from "../src/arms.ts";
import { EstimatingModel } from "../src/estimate.ts";
import { isOutage, type ModelRequest, type ModelResponse } from "../src/model.ts";
import { clozeQuestions, draftQuestions, handQuestions, loadCandidates, loadHandWritten, loadPicked, padChat, replay } from "../src/real-chats.ts";
import { runEval, summarize } from "../src/run.ts";

const FIXTURE = fileURLToPath(new URL("../sets/real-chats/fixture", import.meta.url));
const chats = loadPicked(FIXTURE);
const chat = chats.get("claude-fixture-0001")!;
const profile = PROFILES.claude;

test("a replay splits the chat's turns at 30-minute gaps and asks at the time of turn `at`, so the last session is current", () => {
  const { sessions, asked, date } = replay(chat, 16);
  // Dated in local time, as the web chat shows them.
  const at = (iso: string) => timeLabel(new Date(iso));
  assert.deepEqual(sessions.map((s) => [s.date, s.turns.length]), [[at("2026-03-02T09:00:00Z"), 6], [at("2026-03-05T18:00:00Z"), 6], [at("2026-03-09T07:30:00Z"), 4]]);
  // Turn-log IDs: the turn's time, then its index as the tag.
  assert.equal(sessions[0]!.id, "20260302-090000000-0000");
  assert.equal(currentSession(sessions, new Date(asked))?.session, sessions[2]);
  assert.equal(date, at("2026-03-09T07:40:00Z"));
});

test("hand-written questions map their evidence turns to session keys, and the packet arm sends the app's prompt with that day current", () => {
  const qs = handQuestions(chats, loadHandWritten(FIXTURE));
  assert.equal(qs.length, 3);
  assert.deepEqual(qs[0]!.evidence, { sessions: ["20260302-090000000-0000"], turns: ["20260302-090000000-0000#2"] });
  assert.deepEqual(qs[1]!.evidence.turns, ["20260305-180000000-0006#4"]);
  // Without `at`, the question comes after the last turn.
  assert.equal(qs[2]!.sessions.flatMap((s) => s.turns).length, chat.turns.length);
  // The prefetched search shows as a call in the packet-tools form (#49 made the block the default).
  const { messages } = firstMessages("packet", qs[0]!, { ...profile, packetAs: "tools" });
  const sent = JSON.stringify(messages);
  // Today's turns ride along raw, as in the web chat, and the prefetched search finds the quote.
  assert.match(sent, /From now on, always give me measurements in both feet and meters/);
  assert.match(sent, /"name":"search_history"/);
  assert.match(sent, /214 dollars/);
  assert.throws(() => handQuestions(chats, [{ chat: "missing", question: "q", answer: "a" }]), /no picked chat missing/);
});

test("cloze questions ask for a detail said once, from the older part of the chat, without giving it away", () => {
  const qs = clozeQuestions(chats);
  assert.ok(qs.length >= 2);
  for (const q of qs) {
    assert.ok(!q.question.toLowerCase().includes(q.answer.toLowerCase()), q.question);
    const turn = Number(q.id.match(/cloze(\d+)/)![1]);
    assert.ok(turn < chat.compactedAt!, "from before the window filled");
    assert.ok(chat.turns[turn]!.content.includes(q.answer));
    assert.equal(chat.turns.map((t) => t.content).join(" ").split(q.answer).length - 1, 1, `${q.answer} is said once`);
  }
  assert.ok(qs.some((q) => q.answer === "Ravindra" || q.answer === "214"));
});

test("drafts are the pain-mined failures and updates in picked chats, with empty question and answer to fill in", () => {
  const drafts = draftQuestions(chats, loadCandidates(FIXTURE));
  assert.deepEqual(drafts.map((d) => [d.chat, d.at, d.kind, d.question, d.answer]), [["claude-fixture-0001", 10, "update", "", ""]]);
});

test("padding brings a chat to size with filler before its first turn and keeps compactedAt on the same turn", () => {
  const padded = padChat(chat, 50_000);
  assert.ok(estimateTokens(padded.turns.map((t) => t.content).join("\n")) >= 50_000);
  const shift = padded.turns.length - chat.turns.length;
  assert.equal(padded.turns[shift]!.content, chat.turns[0]!.content);
  assert.equal(padded.compactedAt, chat.compactedAt! + shift);
});

test("the default real-chat arms run end to end on the fixture with the estimate model", async () => {
  const qs = handQuestions(chats, loadHandWritten(FIXTURE));
  const arms = ["packet", "compaction", "full"] as const;
  const answers = await runEval(qs, { model: new EstimatingModel(true), arms: [...arms], reader: "claude-haiku-5-5", judgeModel: "claude-opus-5-5", profile, concurrency: 2 });
  assert.equal(answers.length, qs.length * arms.length);
  assert.ok(answers.every((a) => !a.error), answers.find((a) => a.error)?.error);
  assert.ok(summarize(answers, [...arms]).every((r) => r.totalCost > 0));
});

const big = (n: number, chars: number): Session[] => Array.from({ length: n }, (_, i) => ({ id: `d${i}`, date: `day ${i}`, turns: [{ role: "user", content: `chat ${i} ${"x".repeat(chars)}` }] }));

test("the full arm drops the oldest chats past the window and says so; a history that fits goes whole", () => {
  const q = { id: "f", type: "real-chat", question: "q?", date: "d", answer: "a", abstention: false, evidence: { sessions: [], turns: [] } };
  const fits = firstMessages("full", { ...q, sessions: big(3, 1000) }, profile);
  assert.match(String(fits.messages[0]!.content), /^Past chats:\n\n### Chat on day 0/);
  const over = firstMessages("full", { ...q, sessions: big(10, 100_000) }, profile);
  const text = String(over.messages[0]!.content);
  assert.match(text, /^Past chats \(the oldest were left out to fit the context window\):/);
  assert.ok(!text.includes("chat 0 ") && text.includes("chat 9 "));
  assert.ok(over.contextTokens <= FULL_TOKENS);
});

class Count extends EstimatingModel {
  inputs: number[] = [];
  override async complete(req: ModelRequest): Promise<ModelResponse> {
    if (req.purpose === "summarizer") this.inputs.push(estimateTokens(JSON.stringify(req.messages)));
    return super.complete(req);
  }
}

test("compaction folds a chat too big for one summary call in parts, between turns", async () => {
  const turns = Array.from({ length: 40 }, (_, i) => ({ role: (i % 2 ? "assistant" : "user") as "user" | "assistant", content: `turn ${i} ${"y".repeat(35_000)}` }));
  const model = new Count(false);
  const q = { id: "c", type: "real-chat", question: "q?", date: "d", answer: "a", abstention: false, sessions: [{ id: "one-day", turns }], evidence: { sessions: [], turns: [] } };
  await runArm("compaction", q, { model, reader: "claude-haiku-5-5", profile });
  assert.ok(model.inputs.length >= 4, `${model.inputs.length} folds`);
  assert.ok(Math.max(...model.inputs) < 120_000, `largest fold ${Math.max(...model.inputs)}`);
});

test("one day bigger than the window keeps its newest turns in the full arm", () => {
  const turns = Array.from({ length: 30 }, (_, i) => ({ role: (i % 2 ? "assistant" : "user") as "user" | "assistant", content: `turn ${i} ${"z".repeat(35_000)}` }));
  const q = { id: "g", type: "real-chat", question: "q?", date: "d", answer: "a", abstention: false, sessions: [{ id: "day", date: "day", turns }], evidence: { sessions: [], turns: [] } };
  const text = String(firstMessages("full", q, profile).messages[0]!.content);
  assert.match(text, /^Past chats \(the oldest were left out to fit the context window\):\n\n### Chat on day\n(user|assistant): turn 1[0-9] /);
  assert.ok(text.includes("turn 29 ") && !text.includes("turn 0 "));
});

test("real-chat questions asked at the same point share one compaction summary", async () => {
  const padded = new Map([["c", padChat(chat, 40_000)]]);
  const qs = handQuestions(padded, [
    { chat: "c", question: "one?", answer: "a" },
    { chat: "c", question: "two?", answer: "b" },
  ]);
  const model = new Count(false);
  const answers = await runEval(qs, { model, arms: ["compaction"], reader: "claude-haiku-5-5", judgeModel: "claude-opus-5-5", profile, concurrency: 1 });
  const folds = model.inputs.length;
  assert.ok(folds >= 1);
  assert.equal(answers[1]!.calls.filter((c) => c.purpose === "summarizer" && !c.reused).length, 0);
  const single = new Count(false);
  await runEval(qs.slice(0, 1), { model: single, arms: ["compaction"], reader: "claude-haiku-5-5", judgeModel: "claude-opus-5-5", profile, concurrency: 1 });
  assert.equal(single.inputs.length, folds);
});

test("a prompt past the model's window is an outage, not a wrong answer; other 400s still count as wrong", () => {
  const err = (status: number, message: string) => Object.assign(new Error(message), { status });
  assert.ok(isOutage(err(400, "prompt is too long: 204123 tokens > 200000 maximum")));
  assert.ok(!isOutage(err(400, "messages: roles must alternate")));
});
