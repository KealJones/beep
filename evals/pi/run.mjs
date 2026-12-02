// Runs the Pi coding agent (github.com/earendil-works/pi) on LoCoMo conv-26 the way the MemoryTax paper did
// (arXiv 2610.29823, Appendix B and C), so it can be set against Beep on the same 152 questions:
// a fresh directory per question holding only conv-26/conv.json, the paper's user message, Pi's default tools,
// Claude Opus 5.5 at thinking high, at most 100 turns and 20 minutes, and Pi's final message as the answer.
// A trial that fails or ends without an answer is run again and only the accepted one is counted, as in the paper;
// the spending cap counts every trial.
//
//   node evals/pi/run.mjs [--limit N] [--concurrency 4] [--max-cost 15] [--dry-run]
//
// Writes evals/runs/pi/answers.jsonl (one line per question) and each trial's raw JSON event stream under events/.
// Judge it with evals/pi/judge.ts. Needs Pi on the PATH (or --pi) and ANTHROPIC_API_KEY.

import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, createWriteStream, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
// Node 22.18+ strips TypeScript types by default (Pi itself needs 22.19+), so the eval's own loader and prices load as they are.
import { costOf } from "@beep/core";
import { loadLocomo } from "../src/locomo.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

/** The paper's "Pi, Codex and Claude Code, user message" (Appendix C), word for word. */
export const promptFor = (question) =>
  "Answer a question about the conversation in `conv-26/conv.json`. If the question involves timing, use the conversation date for reference. Provide the shortest possible answer. Use words directly from the conversation when possible. Avoid using subjects in your answer. Your final message is taken as the answer." +
  `\n\nQuestion: ${question}`;

export function piArgs({ model, thinking, prompt }) {
  // --no-session: nothing is written outside the run's folders. --no-context-files: no AGENTS.md or CLAUDE.md from
  // above the temp dir. --offline: no update checks. Tools stay Pi's defaults (read, bash, edit, write); Pi has no web search.
  return ["--mode", "json", "--print", "--no-session", "--no-context-files", "--offline", "--model", `anthropic/${model}`, "--thinking", thinking, "--", prompt];
}

/** What the paper's container held: the conversation as in the official file, without the questions, answers or summaries. */
export function conversationFile(sample) {
  return { sample_id: sample.sample_id, conversation: sample.conversation };
}

/** Folds Pi's JSON events (docs/json.md) into what a trial cost and answered. Feed it one parsed record at a time. */
export function newTally() {
  return { turns: 0, llmCalls: 0, toolCalls: 0, input: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, output: 0, reasoning: 0, piCost: 0, last: undefined, compacted: false };
}
export function addEvent(t, e) {
  if (e.type === "turn_start") t.turns++;
  if (e.type === "message_end" && e.message?.role === "assistant") {
    const m = e.message;
    const u = m.usage ?? {};
    t.llmCalls++;
    t.input += u.input ?? 0;
    t.cacheRead += u.cacheRead ?? 0;
    t.cacheWrite += u.cacheWrite ?? 0;
    t.cacheWrite1h += u.cacheWrite1h ?? 0;
    t.output += u.output ?? 0; // reasoning is already inside output (docs/message-types.md)
    t.reasoning += u.reasoning ?? 0;
    t.piCost += u.cost?.total ?? 0;
    t.toolCalls += (m.content ?? []).filter((b) => b.type === "toolCall").length;
    t.last = m;
  }
  // shortcut: compaction and nested tool usage (compaction_end.result.usage, toolResult.usage) aren't added; neither
  // happens with default tools and a 1M window on one ~25K-token file. Add them if a run's events show either.
  if (e.type === "compaction_start") t.compacted = true;
  return t;
}
export function finish(t, model) {
  const last = t.last;
  const answer = last && last.stopReason === "stop" ? last.content.filter((b) => b.type === "text").map((b) => b.text).join("").trim() : "";
  // Pi reports cacheWrite1h as a subset of cacheWrite; core's Usage keeps the two apart.
  const usage = { input: t.input, output: t.output, cacheRead: t.cacheRead, cacheWrite: t.cacheWrite - t.cacheWrite1h, cacheWrite1h: t.cacheWrite1h };
  return {
    answer,
    // The paper's input tokens: every call's prompt, cached input included.
    inputTokens: t.input + t.cacheRead + t.cacheWrite,
    cachedInputTokens: t.cacheRead,
    cacheWriteTokens: t.cacheWrite,
    outputTokens: t.output,
    reasoningTokens: t.reasoning,
    toolCalls: t.toolCalls,
    turns: t.llmCalls,
    cost: costOf(model, usage),
    piCost: t.piCost,
    stopReason: last?.stopReason,
    // A failed last call (Pi retries a failed call itself first, so an earlier one that recovered doesn't count).
    ...(last && last.stopReason !== "stop" ? { error: last.errorMessage ?? `Pi's last call ended with ${last.stopReason}` } : {}),
    ...(t.compacted ? { note: "Pi compacted the session; its summary call isn't in the token counts." } : {}),
  };
}

/** One trial: Pi in a fresh temp dir, stopped at the turn or time limit. */
async function trial(q, attempt, o) {
  const work = mkdtempSync(join(tmpdir(), "pi-locomo-"));
  mkdirSync(join(work, "conv-26"));
  writeFileSync(join(work, "conv-26", "conv.json"), JSON.stringify(o.convFile));
  const events = createWriteStream(join(o.out, "events", `${q.id}.${attempt}.jsonl`));
  const t = newTally();
  let stopped;
  const started = Date.now();
  const child = spawn(o.pi, piArgs({ model: o.model, thinking: o.thinking, prompt: promptFor(q.question) }), {
    cwd: work,
    env: { ...process.env, PI_CODING_AGENT_DIR: o.agentDir },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const stop = (why) => {
    stopped ??= why;
    child.kill("SIGTERM");
    setTimeout(() => child.kill("SIGKILL"), 5000).unref();
  };
  const timer = setTimeout(() => stop(`time limit (${o.timeoutMin} min)`), o.timeoutMin * 60_000);
  let stderr = "";
  child.stderr.on("data", (d) => (stderr = (stderr + d).slice(-4000)));
  // Split on LF only (docs/json.md: readline also breaks on U+2028/2029, which are valid inside JSON strings).
  let buf = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).replace(/\r$/, "");
      buf = buf.slice(nl + 1);
      if (!line) continue;
      events.write(line + "\n");
      let e;
      try {
        e = JSON.parse(line);
      } catch {
        continue;
      }
      addEvent(t, e);
      if (e.type === "turn_start" && t.turns > o.maxTurns) stop(`turn limit (${o.maxTurns})`);
    }
  });
  const code = await new Promise((res) => {
    child.on("close", res);
    child.on("error", (err) => ((stderr += String(err)), res(-1)));
  });
  clearTimeout(timer);
  events.end();
  const latencyMs = Date.now() - started;
  rmSync(work, { recursive: true, force: true });
  const r = finish(t, o.model);
  const error = stopped ? `Stopped at the ${stopped}` : r.error ?? (code !== 0 ? `pi exited ${code}: ${stderr.trim().slice(-500)}` : !r.answer ? "Empty answer" : undefined);
  // As the repo's evals do: an API failure (refused key, rate limit, overload, server error) is an outage, left out of accuracy.
  const outage = !stopped && /^(401|402|403|408|429|499|5\d\d)\b/.test(r.error ?? "");
  return { ...r, latencyMs, ...(error ? { error, answer: stopped ? "" : r.answer } : {}), ...(outage ? { outage } : {}) };
}

async function answerOne(q, o) {
  const trials = [];
  for (let attempt = 1; attempt <= 1 + o.retries; attempt++) {
    const r = await trial(q, attempt, o);
    trials.push(r);
    o.spent.value += r.cost;
    if (!r.error && r.answer) break;
    if (o.spent.value >= o.maxCost) break;
  }
  const accepted = trials.at(-1);
  return {
    questionId: q.id,
    type: q.type,
    piVersion: o.piVersion,
    model: o.model,
    thinking: o.thinking,
    question: q.question,
    gold: q.answer,
    ...accepted,
    attempts: trials.length,
    // Every trial's cost: what the run really spent on this question, against the paper's accepted-trial cost.
    spentCost: trials.reduce((c, r) => c + r.cost, 0),
  };
}

const shellQuote = (s) => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`);

async function main() {
  const { values: a } = parseArgs({
    options: {
      limit: { type: "string" },
      concurrency: { type: "string", default: "4" },
      "max-cost": { type: "string", default: "15" },
      out: { type: "string", default: join(root, "evals/runs/pi") },
      data: { type: "string", default: join(root, "evals/data/locomo/locomo10.json") },
      pi: { type: "string", default: "pi" },
      model: { type: "string", default: "claude-opus-5-5" },
      thinking: { type: "string", default: "high" },
      "max-turns": { type: "string", default: "100" },
      "timeout-min": { type: "string", default: "20" },
      retries: { type: "string", default: "2" },
      "dry-run": { type: "boolean", default: false },
    },
  });
  const num = (k) => {
    const n = Number(a[k]);
    if (!Number.isFinite(n) || n < 0) throw new Error(`--${k} must be a number, got ${a[k]}`);
    return n;
  };
  const all = loadLocomo(a.data, "conv-26");
  const questions = a.limit ? all.slice(0, num("limit")) : all;
  const sample = JSON.parse(readFileSync(a.data, "utf8")).find((s) => s.sample_id === "conv-26");
  const o = {
    out: a.out,
    // Pi runs in a temp dir, so a relative path to it has to be made absolute first.
    pi: a.pi.includes("/") ? resolve(a.pi) : a.pi,
    model: a.model,
    thinking: a.thinking,
    maxTurns: num("max-turns"),
    timeoutMin: num("timeout-min"),
    retries: num("retries"),
    maxCost: num("max-cost"),
    convFile: conversationFile(sample),
    spent: { value: 0 },
  };

  if (a["dry-run"]) {
    const q = questions[0];
    console.log(`# ${q.id} (${q.type}), gold: ${q.answer}\n# cwd: <fresh temp dir>/ holding conv-26/conv.json (${JSON.stringify(o.convFile).length} bytes, keys: ${Object.keys(o.convFile).join(", ")})`);
    console.log(`# env: PI_CODING_AGENT_DIR=<fresh temp dir per run>, ANTHROPIC_API_KEY from the environment`);
    console.log([o.pi, ...piArgs({ model: o.model, thinking: o.thinking, prompt: promptFor(q.question) })].map(shellQuote).join(" "));
    console.log(`\n# Prompt:\n${promptFor(q.question)}`);
    return;
  }
  if (!process.env.ANTHROPIC_API_KEY) throw new Error("ANTHROPIC_API_KEY isn't set.");
  o.piVersion = execFileSync(o.pi, ["--version"], { encoding: "utf8" }).trim();

  mkdirSync(join(o.out, "events"), { recursive: true });
  // A fresh, empty Pi config per run, so no one's ~/.pi settings, extensions or skills leak in.
  o.agentDir = mkdtempSync(join(tmpdir(), "pi-agent-"));
  const answersPath = join(o.out, "answers.jsonl");
  writeFileSync(answersPath, "");
  let next = 0;
  const worker = async () => {
    while (next < questions.length && o.spent.value < o.maxCost) {
      const q = questions[next++];
      const ans = await answerOne(q, o);
      appendFileSync(answersPath, JSON.stringify(ans) + "\n");
      console.log(`${ans.questionId} ${ans.error ? `ERROR ${ans.error}` : JSON.stringify(ans.answer)} | ${ans.turns} turns, ${ans.toolCalls} tools, ${ans.inputTokens} in, ${(ans.latencyMs / 1000).toFixed(0)}s, $${ans.cost.toFixed(3)} (spent $${o.spent.value.toFixed(2)})`);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, num("concurrency")) }, worker));
  rmSync(o.agentDir, { recursive: true, force: true });
  if (next < questions.length) console.log(`Stopped at $${o.spent.value.toFixed(2)} (cap $${o.maxCost}): ${next} of ${questions.length} questions started.`);
  console.log(`Wrote ${answersPath}`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) await main();
