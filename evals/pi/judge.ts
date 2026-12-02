// Judges evals/pi/run.mjs's answers with the evals' own judge (src/judge.ts: the LoCoMo prompt, the yes-first rule,
// the same AnthropicModel call at effort low) and writes judged.jsonl and summary.md next to them.
//
//   node --experimental-strip-types evals/pi/judge.ts [--judge claude-opus-5-5] [--out evals/runs/pi]
//
// As in the evals: a failed answer or judge call counts as wrong, an API outage is left out of accuracy and counted
// apart, and the judge's cost is kept out of Pi's own.

import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { judge } from "../src/judge.ts";
import { loadLocomo, LOCOMO_TYPES } from "../src/locomo.ts";
import { AnthropicModel, BilledError, costOf, isOutage } from "../src/model.ts";

interface PiAnswer {
  questionId: string;
  type: string;
  question: string;
  gold: string;
  answer: string;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  toolCalls: number;
  turns: number;
  latencyMs: number;
  cost: number;
  spentCost: number;
  attempts: number;
  piVersion: string;
  model: string;
  thinking: string;
  error?: string;
  outage?: boolean;
}
interface Judged extends PiAnswer {
  pass: boolean;
  judgeReply: string;
  judgeCost: number;
  judgeError?: string;
}

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const { values: a } = parseArgs({
  options: {
    judge: { type: "string", default: "claude-opus-5-5" },
    out: { type: "string", default: join(root, "evals/runs/pi") },
    data: { type: "string", default: join(root, "evals/data/locomo/locomo10.json") },
    concurrency: { type: "string", default: "8" },
  },
});
const judgeModel = a.judge!;
const out = a.out!;
const questions = new Map(loadLocomo(a.data!, "conv-26").map((q) => [q.id, q]));
const answers: PiAnswer[] = readFileSync(join(out, "answers.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
const model = new AnthropicModel();

async function grade(ans: PiAnswer): Promise<Judged> {
  const base = { ...ans, pass: false, judgeReply: "", judgeCost: 0 };
  if (ans.outage || ans.error || !ans.answer.trim()) return base;
  const q = questions.get(ans.questionId);
  if (!q) throw new Error(`No question ${ans.questionId} in ${a.data}`);
  try {
    const v = await judge(model, judgeModel, q, ans.answer);
    return { ...base, pass: v.pass, judgeReply: v.reply, judgeCost: costOf(judgeModel, v.usage) };
  } catch (err) {
    const judgeCost = err instanceof BilledError ? costOf(judgeModel, err.usage) : 0;
    return { ...base, judgeCost, judgeError: String(err), ...(isOutage(err) ? { outage: true } : {}) };
  }
}

const judgedPath = join(out, "judged.jsonl");
writeFileSync(judgedPath, "");
const judged: Judged[] = [];
let next = 0;
await Promise.all(
  Array.from({ length: Math.max(1, Number(a.concurrency)) }, async () => {
    while (next < answers.length) {
      const j = await grade(answers[next++]!);
      judged.push(j);
      appendFileSync(judgedPath, JSON.stringify(j) + "\n");
    }
  }),
);

// Averages and accuracy leave out outages, as the evals do; totals count everything spent.
const scored = judged.filter((j) => !j.outage);
const n = scored.length;
const mean = (f: (j: Judged) => number) => (n ? scored.reduce((s, j) => s + f(j), 0) / n : 0);
const pct = (k: number, of: number) => (of ? `${((100 * k) / of).toFixed(1)}%` : "n/a");
const correct = scored.filter((j) => j.pass).length;
const spent = judged.reduce((s, j) => s + j.spentCost, 0);
const accepted = judged.reduce((s, j) => s + j.cost, 0);
const judgeCost = judged.reduce((s, j) => s + j.judgeCost, 0);
const usd = (x: number) => `$${x.toFixed(2)}`;
const types = Object.values(LOCOMO_TYPES);
const lines = [
  `# Pi on LoCoMo conv-26`,
  ``,
  `Pi ${[...new Set(judged.map((j) => j.piVersion))].join(", ")}, ${[...new Set(judged.map((j) => `${j.model} at thinking ${j.thinking}`))].join(", ")}, judged by ${judgeModel}. ${judged.length} of ${questions.size} questions answered.`,
  ``,
  `| | Questions | Correct | Accuracy |`,
  `|---|---|---|---|`,
  `| **All** | ${n} | ${correct} | **${pct(correct, n)}** |`,
  ...types.map((t) => {
    const of = scored.filter((j) => j.type === t);
    return `| ${t.replace("locomo-", "")} | ${of.length} | ${of.filter((j) => j.pass).length} | ${pct(of.filter((j) => j.pass).length, of.length)} |`;
  }),
  ``,
  `| Per question (mean) | |`,
  `|---|---|`,
  `| Input tokens (cached included) | ${Math.round(mean((j) => j.inputTokens)).toLocaleString("en-US")} |`,
  `| Cached input tokens | ${Math.round(mean((j) => j.cachedInputTokens)).toLocaleString("en-US")} |`,
  `| Output tokens (thinking included) | ${Math.round(mean((j) => j.outputTokens)).toLocaleString("en-US")} |`,
  `| Tool calls | ${mean((j) => j.toolCalls).toFixed(1)} |`,
  `| Turns (LLM calls) | ${mean((j) => j.turns).toFixed(1)} |`,
  `| Latency | ${(mean((j) => j.latencyMs) / 1000).toFixed(1)} s |`,
  `| Cost (accepted trial) | $${mean((j) => j.cost).toFixed(4)} |`,
  ``,
  `| Cost | |`,
  `|---|---|`,
  `| Pi, accepted trials (the paper's measure) | ${usd(accepted)} |`,
  `| Pi, every trial (what the run spent) | ${usd(spent)} |`,
  `| Per correct answer | ${correct ? `$${(accepted / correct).toFixed(4)}` : "n/a"} |`,
  `| Scaled to 152 questions | ${judged.length ? usd((accepted / judged.length) * 152) : "n/a"} |`,
  `| Judge (not in Pi's cost) | ${usd(judgeCost)} |`,
  ``,
  `Errors (scored wrong): ${scored.filter((j) => j.error || j.judgeError).length}. Outages (left out of accuracy): ${judged.length - n}. Questions run more than once: ${judged.filter((j) => j.attempts > 1).length}.`,
  ``,
  `MemoryTax (arXiv 2610.29823) reports Pi 1.1.0 with Claude Opus 5.5 at 99%, $6.95 per 152-question rollout, about 10,000 input tokens per question (7,900 cached). Cost here is list price at core's PRICES.`,
];
writeFileSync(join(out, "summary.md"), lines.join("\n") + "\n");
console.log(lines.join("\n"));
