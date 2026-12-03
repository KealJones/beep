// The codex judge (codex-judge.ts) against a fake `codex` on PATH (fixtures/fake-codex): one call per question with every
// rubric item and arm, labels shuffled and mapped back, the schema'd reply read, usage summed, the errors, both
// answers.jsonl formats, and the agreement math.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PROFILES } from "@beep/core";
import { beamQuestions } from "../src/beam.ts";
import { ClaudeCliModel } from "../src/claude-cli.ts";
import { CODEX_NOT_INSTALLED, CodexFatal, CodexJudge, codexJudgeAnswers, codexLogin, codexSummary, cohensKappa, loadAnswerFiles, readJudged, readScores, shuffled, type Judgeable, type JudgedLine } from "../src/codex-judge.ts";
import type { Question } from "../src/longmemeval.ts";
import { isOutage } from "../src/model.ts";
import { runEval } from "../src/run.ts";
import { runSessions } from "../beam/session.ts";
import { CONVERSATION, useFake } from "./fake-claude.ts";

const FAKE_CODEX = new URL("./fixtures/fake-codex", import.meta.url).pathname;
function useCodex(mode?: string): () => { args: string[]; stdin: string; cwd: string; env: Record<string, string> }[] {
  const dir = mkdtempSync(join(tmpdir(), "fake-codex-"));
  if (!process.env.PATH!.startsWith(FAKE_CODEX)) process.env.PATH = `${FAKE_CODEX}:${process.env.PATH}`;
  process.env.FAKE_CODEX_LOG = join(dir, "log.jsonl");
  if (mode) process.env.FAKE_CODEX_MODE = mode;
  else delete process.env.FAKE_CODEX_MODE;
  return () => {
    try {
      return readFileSync(process.env.FAKE_CODEX_LOG!, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    } catch {
      return [];
    }
  };
}

const question = (n: number): Question => ({ id: `beam-100K-7-information_extraction-${n}`, type: "information_extraction", question: "?", date: "2024/04/05 (Fri) 00:00", answer: "", rubric: ["states March 29", "names the sprint"], abstention: false, sessions: [], evidence: { sessions: [], turns: [] } });
const answer = (q: Question, arm: string, text: string, more: Partial<Judgeable> = {}): Judgeable => ({ questionId: q.id, type: q.type, arm, repeat: 0, answer: text, pass: false, judgeReply: "", ...more });
const out = () => mkdtempSync(join(tmpdir(), "codex-out-"));

test("one codex call per question, with every rubric item and every arm's answer, labels mapped back to arms", async () => {
  const log = useCodex();
  process.env.OPENAI_API_KEY = "sk-should-not-reach-codex";
  const qs = Array.from({ length: 6 }, (_, i) => question(i));
  const answers = qs.flatMap((q) => [answer(q, "packet", "right: March 29"), answer(q, "cc-search", "half of it"), answer(q, "cc-autocompact", "no idea")]);
  const dir = out();
  const md = await codexJudgeAnswers(answers, new Map(qs.map((q) => [q.id, q])), { out: dir, log: () => {} });
  delete process.env.OPENAI_API_KEY;
  const calls = log();
  assert.equal(calls.length, 6);
  for (const c of calls) {
    assert.equal(c.stdin.match(/<response id=/g)!.length, 3);
    assert.equal(c.stdin.match(/<criterion id=/g)!.length, 2);
    assert.ok(!c.stdin.includes("packet") && !c.stdin.includes("cc-search"), "arm names stay out of the prompt");
    assert.equal(c.env.OPENAI_API_KEY, undefined);
    assert.ok(c.cwd.startsWith(tmpdir()));
  }
  const args = calls[0]!.args;
  for (const a of ["exec", "--json", "--ephemeral", "--skip-git-repo-check", "--ignore-user-config", 'model_reasoning_effort="low"', 'web_search="disabled"', "--output-schema", "-"]) assert.ok(args.includes(a), a);
  assert.equal(args[args.indexOf("-m") + 1], "gpt-6.1-terra");
  assert.equal(args[args.indexOf("--sandbox") + 1], "read-only");
  assert.ok(args.some((a) => a.startsWith("model_instructions_file=")));
  const schema = JSON.parse(readFileSync(args[args.indexOf("--output-schema") + 1]!, "utf8"));
  assert.deepEqual(schema.properties.scores.items.properties.score.enum, [0, 0.5, 1]);

  const lines = readJudged(join(dir, "judged-codex.jsonl"));
  // Shuffled per question: the arms don't sit under the same labels every time.
  assert.ok(new Set(lines.map((l) => Object.values(l.labels).join(","))).size > 1);
  for (const l of lines) {
    assert.equal(l.verdicts!["packet|0"]!.score, 1);
    assert.equal(l.verdicts!["cc-search|0"]!.score, 0.5);
    assert.equal(l.verdicts!["cc-autocompact|0"]!.score, 0);
    assert.deepEqual(l.verdicts!["packet|0"]!.items.map((x) => x.item), [1, 2]);
    assert.equal(l.model, "gpt-6.1-terra");
  }
  // Usage summed over the six calls.
  const input = lines.reduce((s, l) => s + l.usage!.input, 0);
  assert.match(md, new RegExp(`6 calls; input ${input.toLocaleString("en-US")} tokens, 144,000 of them cached`));
  assert.match(md, /output [\d,]+, 42 of them reasoning/);
  assert.match(md, /# BEAM, rejudged by gpt-6.1-terra through Codex/);
  assert.match(md, /\| packet \| 6 \| 100\.0% \|/);
});

test("--judge-each: one call per answer; the same question's shuffle is the same every time", async () => {
  const log = useCodex();
  const q = question(0);
  await codexJudgeAnswers([answer(q, "a", "right"), answer(q, "b", "right")], new Map([[q.id, q]]), { out: out(), each: true, log: () => {} });
  assert.equal(log().length, 2);
  assert.deepEqual(shuffled([1, 2, 3, 4, 5], "q1"), shuffled([1, 2, 3, 4, 5], "q1"));
});

test("failed and empty answers score 0 without a call; outages are left out", async () => {
  const log = useCodex();
  const q = question(0);
  const answers = [answer(q, "a", "right"), answer(q, "b", "", { error: "Empty answer" }), answer(q, "c", "", { error: "529", outage: true })];
  const md = await codexJudgeAnswers(answers, new Map([[q.id, q]]), { out: out(), log: () => {} });
  assert.equal(log()[0]!.stdin.match(/<response id=/g)!.length, 1);
  assert.match(md, /\| b \| 1 \| 0\.0% \|/);
  assert.doesNotMatch(md, /\| c \|/);
});

test("the reply must score every response on every criterion once, at 0, 0.5 or 1", () => {
  const ok = JSON.stringify({ scores: [{ response: "B", criterion: 2, score: 0.5, reason: "r" }, { response: "B", criterion: 1, score: 1, reason: "r" }] });
  assert.deepEqual(readScores("```json\n" + ok + "\n```", ["B"], 2).get("B")!.map((x) => x.score), [1, 0.5]);
  assert.throws(() => readScores(ok, ["A", "B"], 2), /Response A has 0 of 2/);
  assert.throws(() => readScores(JSON.stringify({ scores: [{ response: "A", criterion: 1, score: 0.7 }] }), ["A"], 1), /Bad entry/);
  assert.throws(() => readScores(JSON.stringify({ scores: [{ response: "A", criterion: 1, score: 1 }, { response: "A", criterion: 1, score: 0 }] }), ["A"], 1), /twice/);
});

test("an unreadable reply is an error for that question, and the next run judges it again", async () => {
  useCodex("garbage");
  const q = question(0);
  const dir = out();
  await codexJudgeAnswers([answer(q, "a", "right")], new Map([[q.id, q]]), { out: dir, log: () => {} });
  assert.match(readJudged(join(dir, "judged-codex.jsonl"))[0]!.error!, /Reply: I think/);
  const log = useCodex();
  const md = await codexJudgeAnswers([answer(q, "a", "right")], new Map([[q.id, q]]), { out: dir, log: () => {} });
  assert.equal(log().length, 1);
  assert.match(md, /\| a \| 1 \| 100\.0% \|/);
});

test("a missing binary, login or model is a clear fatal error; a usage limit stops and keeps what was judged", async () => {
  useCodex();
  assert.match(codexLogin(), /Logged in using ChatGPT/);
  await assert.rejects(new CodexJudge({ bin: "/nonexistent/codex" }).call("hi"), (e) => e instanceof CodexFatal && e.message === CODEX_NOT_INSTALLED);
  assert.throws(() => codexLogin("/nonexistent/codex"), (e) => e instanceof CodexFatal && /No `codex` on PATH/.test((e as Error).message));
  useCodex("logout");
  assert.throws(() => codexLogin(), /isn't logged in. Run `codex login`/);
  await assert.rejects(new CodexJudge().call("hi"), CodexFatal);
  useCodex("nomodel");
  await assert.rejects(new CodexJudge().call("hi"), (e) => e instanceof CodexFatal && /can't use gpt-6.1-terra in Codex. Run `codex`, type \/model/.test((e as Error).message));
  useCodex("limit");
  const q = question(0);
  const dir = out();
  await assert.rejects(codexJudgeAnswers([answer(q, "a", "right")], new Map([[q.id, q]]), { out: dir, log: () => {} }), (e) => isOutage(e) && /picks up where this stopped/.test((e as Error).message));
  assert.match(readFileSync(join(dir, "summary-codex.md"), "utf8"), /0 calls/);
});

test("Cohen's kappa over 0, 0.5 and 1", () => {
  assert.ok(Math.abs(cohensKappa([[1, 1], [1, 0], [0, 0], [0.5, 0.5], [1, 1], [0, 1]]) - 5 / 11) < 1e-12);
  assert.equal(cohensKappa([[1, 1], [0, 0]]), 1);
  assert.ok(Number.isNaN(cohensKappa([[1, 1], [1, 1]])));
  assert.ok(Number.isNaN(cohensKappa([])));
});

test("the summary puts codex beside the Claude judge, with per-item agreement and kappa", () => {
  const q = question(0);
  const claude = (scores: number[]) => JSON.stringify(scores.map((score) => ({ score, reply: "{}" })));
  const answers = [answer(q, "a", "x", { score: 0.75, judgeReply: claude([1, 0.5]) }), answer({ ...q, id: "q2" }, "a", "y", { score: 0.5, judgeReply: claude([0, 1]) })];
  const lines: JudgedLine[] = [
    { group: q.id, questionId: q.id, type: q.type, labels: { A: "a|0" }, verdicts: { "a|0": { score: 1, items: [{ item: 1, score: 1, reason: "" }, { item: 2, score: 1, reason: "" }] } } },
    { group: "q2", questionId: "q2", type: q.type, labels: { A: "a|0" }, verdicts: { "a|0": { score: 0.5, items: [{ item: 1, score: 0, reason: "" }, { item: 2, score: 1, reason: "" }] } } },
  ];
  const md = codexSummary(answers, lines, { model: "gpt-6.1-terra", each: false });
  // Items: (1,1) (1,0.5) (0,0) (1,1): 3 of 4 agree; kappa (0.75 - 0.5) / 0.5.
  const pe = (3 / 4) * (2 / 4) + (1 / 4) * (1 / 4) + 0;
  assert.match(md, new RegExp(`\\| a \\| 2 \\| 75\\.0% \\| 75\\.0% vs 62\\.5% \\(2\\) \\| 4 \\| 75\\.0% \\| ${((0.75 - pe) / (1 - pe)).toFixed(2)} \\| 0 \\|`));
  assert.match(md, /\| information_extraction \| 75\.0% \(62\.5%\) \|/);
});

function beamData(): string {
  const dir = mkdtempSync(join(tmpdir(), "beam-data-"));
  writeFileSync(join(dir, "100K.jsonl"), JSON.stringify(CONVERSATION) + "\n");
  return dir;
}

test("eval run with the codex judge, the session runner's --judge codex, and rejudge over both answers.jsonl formats", async () => {
  useFake();
  const log = useCodex();
  const data = beamData();
  const questions = beamQuestions(CONVERSATION);
  // The harness (eval run --backend claude-cli --judge-backend codex): no Claude judge, codex once per question at the end.
  const harness = out();
  const answers = await runEval(questions, { arms: ["packet-notools"], reader: "claude-haiku-5-5", judgeModel: "claude-sonnet-5-5", profile: PROFILES.claude, concurrency: 1, model: new ClaudeCliModel(), outDir: harness, judged: false, codexJudge: {} });
  assert.ok(answers.every((a) => a.judgeReply === "(not judged)" && !a.calls.some((c) => c.purpose === "judge")));
  assert.equal(log().length, 4);
  assert.equal(readJudged(join(harness, "judged-codex.jsonl")).length, 4);
  // The session runner with --judge codex.
  const session = out();
  const code = await runSessions({ split: "100K", data: join(data, "100K.jsonl"), arms: ["cc-autocompact", "cc-search"], model: "claude-opus-5-5", out: session, bin: "claude", log: () => {}, codexJudge: {} });
  assert.equal(code, 0);
  assert.equal(log().length, 8);
  assert.equal(log()[7]!.stdin.match(/<response id=/g)!.length, 2);
  assert.match(readFileSync(join(session, "summary-codex.md"), "utf8"), /\| cc-search \| 4 \|/);

  // Claude-judged answers from both runners, then rejudged together: one call per question for all three arms.
  const judgedHarness = out();
  await runEval(questions, { arms: ["packet-notools"], reader: "claude-haiku-5-5", judgeModel: "claude-sonnet-5-5", profile: PROFILES.claude, concurrency: 1, model: new ClaudeCliModel(), outDir: judgedHarness });
  const judgedSession = out();
  await runSessions({ split: "100K", data: join(data, "100K.jsonl"), arms: ["cc-autocompact", "cc-search"], model: "claude-opus-5-5", judgeModel: "claude-sonnet-5-5", out: judgedSession, bin: "claude", log: () => {} });
  const loaded = loadAnswerFiles([join(judgedHarness, "answers.jsonl"), judgedSession]);
  assert.deepEqual([...new Set(loaded.map((a) => a.arm))].sort(), ["cc-autocompact", "cc-search", "packet-notools"]);
  const before = log().length;
  const rejudged = out();
  const md = await codexJudgeAnswers(loaded, new Map(questions.map((q) => [q.id, q])), { out: rejudged, log: () => {} });
  assert.equal(log().length - before, 4);
  assert.ok(log().slice(before).every((c) => c.stdin.match(/<response id=/g)!.length === 3));
  // The fake Claude judge gave every item 0.5 and the fake reader never says "right": codex 0 against Claude's 50%.
  assert.match(md, /\| packet-notools \| 4 \| 0\.0% \| 0\.0% vs 50\.0% \(4\) \| 4 \| 0\.0% \| 0\.00 \| 0 \|/);
  assert.match(md, /\| cc-search \| 4 \| 0\.0% \| 0\.0% vs 50\.0% \(4\) \|/);
  // The same arm from two runs keeps both, named by folder.
  const twice = loadAnswerFiles([judgedSession, join(judgedSession, "answers.jsonl")]);
  assert.ok(twice.every((a) => a.arm.includes(":cc-")));
});
