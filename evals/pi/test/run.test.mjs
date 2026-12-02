// Free checks for the Pi harness: event parsing on a recorded Pi 1.1.0 stream, and whole runs against fake-pi.mjs
// (temp-dir layout, answers.jsonl, turn limit, retries, cost). Run: node --test evals/pi/test/run.test.mjs
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { addEvent, finish, newTally, promptFor } from "../run.mjs";

const here = import.meta.dirname;
const run = join(here, "..", "run.mjs");
const fake = join(here, "fake-pi.mjs");
chmodSync(fake, 0o755);

test("a recorded Pi 1.1.0 stream with a refused key has no answer, the 401 as its error, and no cost", () => {
  const t = newTally();
  for (const l of readFileSync(join(here, "pi-1.1.0-401.jsonl"), "utf8").split("\n").filter(Boolean)) addEvent(t, JSON.parse(l));
  const r = finish(t, "claude-opus-5-5");
  assert.equal(r.answer, "");
  assert.match(r.error, /^401 /);
  assert.equal(r.turns, 1);
  assert.equal(r.cost, 0);
});

test("the prompt is the paper's, with the question last", () => {
  assert.match(promptFor("Q?"), /^Answer a question about the conversation in `conv-26\/conv.json`\..*Your final message is taken as the answer\.\n\nQuestion: Q\?$/s);
});

const runWith = (mode, extra = []) => {
  const out = mkdtempSync(join(tmpdir(), "pi-test-"));
  execFileSync(process.execPath, [run, "--pi", fake, "--out", out, ...extra], { env: { ...process.env, FAKE_PI: mode, ANTHROPIC_API_KEY: "test" }, stdio: "pipe" });
  return readFileSync(join(out, "answers.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
};

test("a run answers, counts tokens, tool calls and cost at core's Opus 5.5 prices", () => {
  const rows = runWith("answer", ["--limit", "2", "--concurrency", "2"]);
  assert.deepEqual(rows.map((r) => r.questionId).sort(), ["conv-26-q0", "conv-26-q1"]);
  const r = rows.find((x) => x.questionId === "conv-26-q0");
  assert.equal(r.answer, "7 May 2023");
  assert.equal(r.gold, "7 May 2023");
  assert.equal(r.type, "locomo-temporal");
  assert.equal(r.toolCalls, 1);
  assert.equal(r.turns, 2);
  assert.equal(r.inputTokens, 10 + 2000 + 100 + 20 + 2100);
  assert.equal(r.cachedInputTokens, 4100);
  assert.equal(r.outputTokens, 80);
  // $4/M input, $0.20/M cache read, 1.25x input for a 5-minute cache write, $20/M output.
  assert.ok(Math.abs(r.cost - (30 * 4 + 4100 * 0.2 + 100 * 4 * 1.25 + 80 * 20) / 1e6) < 1e-12);
  assert.equal(r.attempts, 1);
  assert.equal(r.error, undefined);
});

test("the turn limit stops Pi with no answer, and the trial is run again", () => {
  const [r] = runWith("loop", ["--limit", "1", "--max-turns", "3", "--retries", "1"]);
  assert.equal(r.answer, "");
  assert.match(r.error, /turn limit \(3\)/);
  assert.equal(r.attempts, 2);
  assert.ok(r.toolCalls >= 3);
});

test("the cost cap stops new questions", () => {
  const rows = runWith("answer", ["--limit", "5", "--concurrency", "1", "--max-cost", "0.000001"]);
  assert.equal(rows.length, 1);
});
