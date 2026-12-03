// A second, non-Claude judge for BEAM, on a ChatGPT plan through the Codex CLI (`codex exec`), with no API key. Built to
// spend as little of the plan as it can: one call per question, with every rubric item and every arm's answer to that
// question in it (answers labeled A, B, C... in an order shuffled per question, so the judge can't tell arms apart), a
// JSON Schema for the reply (--output-schema), low reasoning effort, no tools, no web search, no user config, and a short
// instructions file in place of Codex's own (model_instructions_file, config reference). Each call's usage from
// turn.completed goes into judged-codex.jsonl, and summary-codex.md sums it.
//
// BEAM's own judge (judge.ts) is one call per rubric item on GPT-4.1 mini; this batches, and runs on a current GPT model.
// Docs: learn.chatgpt.com/docs/non-interactive-mode, /docs/developer-commands (codex exec), /docs/config-file/config-reference.

import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { BEAM_SEED, beamQuestions, loadBeamFile } from "./beam.ts";
import { BEAM_JUDGE } from "./judge.ts";
import type { Question } from "./longmemeval.ts";

/** GPT-6.1 Terra, the fast, efficient model Codex offers on ChatGPT plans. GPT-6 Luna, 4.1 mini's named replacement, isn't offered to ChatGPT sign-ins. */
export const DEFAULT_CODEX_MODEL = "gpt-6.1-terra";

export class CodexFatal extends Error {
  name = "CodexFatal";
}
/** A usage limit or server error on the plan's side: the run stops and keeps what it has (model.ts isOutage reads `outage`). */
export class CodexOutage extends Error {
  name = "CodexOutage";
  outage = true;
}

export const CODEX_NOT_INSTALLED = "No `codex` on PATH. Install the Codex CLI (npm i -g @openai/codex, or brew install codex), run `codex login` with your ChatGPT plan, then run this again.";
export const CODEX_NOT_LOGGED_IN = "Codex isn't logged in. Run `codex login` and sign in with ChatGPT, then run this again. Nothing was judged.";

// Not a bare "auth": Codex's MCP worker prints AuthRequired on stderr when a run ends for other reasons.
const LOGIN = /not logged in|log ?in|unauthori[sz]ed|\b401\b/i;
const NO_MODEL = /model_not_found|model is not supported|not_in_accessible_catalog/i;
const LIMIT = /usage limit|rate limit|limit reached|quota|\b429\b|overloaded|\b5\d\d\b/i;

/** `codex login status` (exit 0 when logged in): the line it prints, or a fatal error saying what's missing. */
export function codexLogin(bin = "codex"): string {
  const out = spawnSync(bin, ["login", "status"], { encoding: "utf8", env: codexEnv() });
  if ((out.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") throw new CodexFatal(CODEX_NOT_INSTALLED);
  const said = `${out.stdout ?? ""} ${out.stderr ?? ""}`.trim();
  if (out.status !== 0) throw new CodexFatal(`${CODEX_NOT_LOGGED_IN}${said ? ` (codex said: ${said.slice(0, 200)})` : ""}`);
  return said;
}

/** No API key in the child's environment, so Codex uses the ChatGPT login and never bills a key. */
function codexEnv(): NodeJS.ProcessEnv {
  const { OPENAI_API_KEY: _a, CODEX_API_KEY: _b, ...env } = process.env;
  return env;
}

export interface CodexUsage {
  input: number;
  cached: number;
  output: number;
  reasoning: number;
}

/** Reads `codex exec --json`: the last agent message, usage summed over turn.completed, a model if any event names one. */
export function parseCodexEvents(stdout: string): { text: string; usage: CodexUsage; model?: string; error?: string } {
  const usage = { input: 0, cached: 0, output: 0, reasoning: 0 };
  let text = "";
  let model: string | undefined;
  let error: string | undefined;
  for (const line of stdout.split("\n")) {
    let e: Record<string, any>;
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    if (e.type === "item.completed" && e.item?.type === "agent_message") text = String(e.item.text ?? "");
    if (e.type === "turn.completed") {
      const u = e.usage ?? {};
      usage.input += u.input_tokens ?? 0;
      usage.cached += u.cached_input_tokens ?? 0;
      usage.output += u.output_tokens ?? 0;
      usage.reasoning += u.reasoning_output_tokens ?? 0;
    }
    if (e.type === "turn.failed") error = String(e.error?.message ?? "turn failed");
    if (e.type === "error") error ??= typeof e.message === "string" ? e.message : JSON.stringify(e.error ?? e);
    // The documented events name no model; kept in case a version adds one.
    if (typeof e.model === "string") model = e.model;
  }
  return { text, usage, model, error };
}

const INSTRUCTIONS = "You grade answers against rubric criteria. Use no tools and run no commands. Reply with only the JSON object the user asks for.";

export const SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["scores"],
  properties: {
    scores: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["response", "criterion", "score", "reason"],
        properties: { response: { type: "string" }, criterion: { type: "integer" }, score: { type: "number", enum: [0, 0.5, 1] }, reason: { type: "string" } },
      },
    },
  },
};

/** The argv for one judge call; the prompt goes on stdin (`-`). */
export function codexArgs(o: { model: string; schemaFile: string; instructionsFile: string }): string[] {
  const c = (kv: string) => ["-c", kv];
  return [
    "exec",
    "--json",
    "--ephemeral",
    "--skip-git-repo-check",
    "--ignore-user-config",
    "--ignore-rules",
    "--sandbox",
    "read-only",
    "--color",
    "never",
    "-m",
    o.model,
    ...c('model_reasoning_effort="low"'),
    ...c('model_reasoning_summary="none"'),
    ...c('web_search="disabled"'),
    ...c("features.shell_tool=false"),
    ...c("features.view_image=false"),
    ...c("skills.bundled.enabled=false"),
    ...c(`model_instructions_file=${JSON.stringify(o.instructionsFile)}`),
    "--output-schema",
    o.schemaFile,
    "-",
  ];
}

/** One `codex exec` in an empty folder outside any repo, so no AGENTS.md or project file is read. */
export class CodexJudge {
  bin: string;
  model: string;
  cwd: string;
  private schemaFile: string;
  private instructionsFile: string;

  constructor(o: { bin?: string; model?: string } = {}) {
    this.bin = o.bin ?? "codex";
    this.model = o.model ?? DEFAULT_CODEX_MODEL;
    this.cwd = realpathSync(mkdtempSync(join(tmpdir(), "beep-codex-cwd-")));
    const files = mkdtempSync(join(tmpdir(), "beep-codex-files-"));
    this.schemaFile = join(files, "schema.json");
    this.instructionsFile = join(files, "instructions.md");
    writeFileSync(this.schemaFile, JSON.stringify(SCHEMA));
    writeFileSync(this.instructionsFile, INSTRUCTIONS);
  }

  args(): string[] {
    return codexArgs({ model: this.model, schemaFile: this.schemaFile, instructionsFile: this.instructionsFile });
  }

  async call(prompt: string): Promise<{ text: string; usage: CodexUsage; model?: string; latencyMs: number }> {
    const started = Date.now();
    const out = await new Promise<{ stdout: string; stderr: string; code: number | null }>((resolve, reject) => {
      const child = spawn(this.bin, this.args(), { cwd: this.cwd, env: codexEnv(), stdio: ["pipe", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (d) => (stdout += d));
      child.stderr.on("data", (d) => (stderr += d));
      child.on("error", (e: NodeJS.ErrnoException) => reject(e.code === "ENOENT" ? new CodexFatal(CODEX_NOT_INSTALLED) : e));
      child.on("close", (code) => resolve({ stdout, stderr, code }));
      child.stdin.on("error", () => {});
      child.stdin.end(prompt);
    });
    const r = parseCodexEvents(out.stdout);
    // An error event before a finished turn (a retry, say) is fine; a nonzero exit or no reply is not.
    if (out.code !== 0 || !r.text) {
      const said = `${r.error ?? ""} ${out.stderr}`.trim().slice(0, 400) || `codex exited ${out.code} with no reply`;
      if (NO_MODEL.test(said)) throw new CodexFatal(`Your ChatGPT plan can't use ${this.model} in Codex. Run \`codex\`, type /model to see what it offers, and pass one with --judge-model. Nothing was judged. (codex said: ${said})`);
      if (LIMIT.test(said)) throw new CodexOutage(`codex exec failed: ${said}`);
      if (LOGIN.test(said)) throw new CodexFatal(`${CODEX_NOT_LOGGED_IN} (codex said: ${said})`);
      throw new Error(`codex exec failed: ${said}`);
    }
    return { ...r, latencyMs: Date.now() - started };
  }
}

// BEAM's rubric guidance word for word (judge.ts), from EVALUATION RUBRIC up to its one-item OUTPUT FORMAT. It goes
// first so the fixed part of every prompt is one cacheable prefix; the criteria and answers follow.
const GUIDE = BEAM_JUDGE.slice(BEAM_JUDGE.indexOf("## EVALUATION RUBRIC:"), BEAM_JUDGE.indexOf("## OUTPUT FORMAT:")).trim();

/** One prompt for every rubric item of a question and every answer to it. Like BEAM's, it never fills in the QUESTION. */
export function codexJudgePrompt(rubric: string[], responses: { label: string; text: string }[]): string {
  return [
    "You are an expert evaluator tasked with judging whether each LLM response below demonstrates compliance with each RUBRIC CRITERION below. Judge every response against every criterion on its own, as if that pair were the only one. The responses come from different systems, in no particular order.",
    "",
    GUIDE,
    "",
    "## OUTPUT FORMAT:",
    'Return a JSON object with a "scores" list holding one entry per response and criterion: {"response": "<response id>", "criterion": <criterion id>, "score": 1.0, 0.5 or 0.0, "reason": "<one short sentence>"}.',
    "",
    "## RUBRIC CRITERIA",
    ...rubric.map((r, i) => `<criterion id="${i + 1}">${r}</criterion>`),
    "",
    "## RESPONSES TO EVALUATE",
    ...responses.map((r) => `<response id="${r.label}">\n${r.text}\n</response>`),
    "",
    `That is ${responses.length * rubric.length} entries: ${responses.length} response(s) × ${rubric.length} criteria.`,
  ].join("\n");
}

export interface ItemScore {
  item: number;
  score: number;
  reason: string;
}

/** The reply's scores per label, in criterion order; throws unless every label × criterion is there once, at 0, 0.5 or 1. */
export function readScores(reply: string, labels: string[], items: number): Map<string, ItemScore[]> {
  const parsed = JSON.parse(reply.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/, "$1")) as { scores?: { response?: unknown; criterion?: unknown; score?: unknown; reason?: unknown }[] };
  const out = new Map(labels.map((l) => [l, [] as ItemScore[]]));
  for (const s of parsed.scores ?? []) {
    const list = out.get(String(s.response));
    const item = Number(s.criterion);
    const score = Number(s.score);
    if (!list || !Number.isInteger(item) || item < 1 || item > items || ![0, 0.5, 1].includes(score)) throw new Error(`Bad entry in the judge's reply: ${JSON.stringify(s).slice(0, 120)}`);
    if (list.some((x) => x.item === item)) throw new Error(`Response ${s.response} criterion ${item} scored twice`);
    list.push({ item, score, reason: String(s.reason ?? "") });
  }
  for (const [l, list] of out) {
    if (list.length !== items) throw new Error(`Response ${l} has ${list.length} of ${items} criteria scored`);
    list.sort((a, b) => a.item - b.item);
  }
  return out;
}

/** A per-question shuffle, seeded by the question's id, so a rerun shows the judge the same order. */
export function shuffled<T>(xs: T[], key: string, seed = BEAM_SEED): T[] {
  let a = [...key].reduce((h, c) => Math.imul(h ^ c.charCodeAt(0), 16777619) >>> 0, 2166136261 ^ seed) >>> 0;
  const rand = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), a | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const out = [...xs];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

const LABELS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";

/** What the codex judge needs of an answer; both answers.jsonl formats (run.ts and beam/session.ts) have it. */
export interface Judgeable {
  questionId: string;
  type: string;
  arm: string;
  repeat?: number;
  answer: string;
  pass: boolean;
  score?: number;
  judgeReply: string;
  error?: string;
  outage?: boolean;
}

/** One line of judged-codex.jsonl: one codex call (or a failed one), with each answer's verdict under its key. */
export interface JudgedLine {
  group: string;
  questionId: string;
  type: string;
  model?: string;
  requestedModel?: string;
  usage?: CodexUsage;
  latencyMs?: number;
  labels: Record<string, string>;
  verdicts?: Record<string, { score: number; items: ItemScore[] }>;
  error?: string;
  outage?: boolean;
}

export const keyOf = (a: Pick<Judgeable, "arm" | "repeat">) => `${a.arm}|${a.repeat ?? 0}`;
/** A failed or empty answer scores 0 without a call, as in the harness; an outage is left out. */
const needsCall = (a: Judgeable) => !a.outage && !a.error && !!a.answer.trim();

/**
 * Judges every answer with codex, one call per question (or per answer with `each`), into <out>/judged-codex.jsonl, then
 * writes <out>/summary-codex.md. Picks up where an earlier run into the same folder stopped. Returns the summary.
 */
export async function codexJudgeAnswers(answers: Judgeable[], questions: Map<string, Question>, o: { out: string; bin?: string; model?: string; each?: boolean; log?: (l: string) => void }): Promise<string> {
  const log = o.log ?? ((l: string) => console.error(l));
  const judge = new CodexJudge({ bin: o.bin, model: o.model });
  mkdirSync(o.out, { recursive: true });
  const file = join(o.out, "judged-codex.jsonl");
  const done = new Set(readJudged(file).filter((l) => !l.error).map((l) => l.group));
  const groups = new Map<string, Judgeable[]>();
  for (const a of answers.filter(needsCall)) {
    const g = o.each ? `${a.questionId}|${keyOf(a)}` : a.questionId;
    groups.set(g, [...(groups.get(g) ?? []), a]);
  }
  let stopped: Error | undefined;
  for (const [group, mine] of groups) {
    if (done.has(group)) continue;
    const q = questions.get(mine[0]!.questionId);
    if (!q?.rubric?.length) throw new Error(`No BEAM rubric for ${mine[0]!.questionId}: the codex judge scores BEAM's rubric only.`);
    const order = shuffled(mine, group);
    const labels = Object.fromEntries(order.map((a, i) => [LABELS[i]!, keyOf(a)]));
    const base = { group, questionId: q.id, type: mine[0]!.type, requestedModel: judge.model, labels };
    try {
      const r = await judge.call(codexJudgePrompt(q.rubric, order.map((a, i) => ({ label: LABELS[i]!, text: a.answer }))));
      let line: JudgedLine = { ...base, model: r.model ?? judge.model, usage: r.usage, latencyMs: r.latencyMs };
      try {
        const scores = readScores(r.text, Object.keys(labels), q.rubric.length);
        line.verdicts = Object.fromEntries([...scores].map(([l, items]) => [labels[l]!, { score: items.reduce((s, x) => s + x.score, 0) / items.length, items }]));
      } catch (e) {
        line = { ...line, error: `${(e as Error).message}. Reply: ${r.text.slice(0, 200)}` };
      }
      appendFileSync(file, JSON.stringify(line) + "\n");
      log(`  codex ${group}: ${line.error ? `error: ${line.error.slice(0, 120)}` : Object.entries(line.verdicts!).map(([k, v]) => `${k.split("|")[0]} ${v.score}`).join(", ")} (${r.usage.input.toLocaleString("en-US")} in, ${r.usage.cached.toLocaleString("en-US")} cached, ${r.usage.output} out)`);
    } catch (e) {
      if (e instanceof CodexFatal) throw e;
      if (e instanceof CodexOutage) {
        stopped = e;
        break;
      }
      appendFileSync(file, JSON.stringify({ ...base, error: String(e) }) + "\n");
      log(`  codex ${group}: error: ${String(e).slice(0, 160)}`);
    }
  }
  const md = codexSummary(answers, readJudged(file), { model: judge.model, each: !!o.each });
  writeFileSync(join(o.out, "summary-codex.md"), md);
  if (stopped) throw new CodexOutage(`${stopped.message}\nStopped. What was judged so far is in ${file}; the same command picks up where this stopped.`);
  return md;
}

export const readJudged = (file: string): JudgedLine[] =>
  existsSync(file)
    ? readFileSync(file, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l))
    : [];

/** The Claude judge's per-item scores from a BEAM judgeReply (judge.ts writes `[{score, reply}, ...]`), if there are any. */
export function claudeItems(a: Pick<Judgeable, "judgeReply">): number[] | undefined {
  try {
    const xs = JSON.parse(a.judgeReply) as { score?: unknown }[];
    return Array.isArray(xs) && xs.length && xs.every((x) => typeof x?.score === "number") ? xs.map((x) => x.score as number) : undefined;
  } catch {
    return undefined;
  }
}

/** Cohen's kappa over the three score levels; NaN when both judges gave one level only (chance agreement is then 1). */
export function cohensKappa(pairs: [number, number][]): number {
  if (!pairs.length) return NaN;
  const n = pairs.length;
  const po = pairs.filter(([a, b]) => a === b).length / n;
  const pe = [0, 0.5, 1].reduce((s, l) => s + (pairs.filter(([a]) => a === l).length / n) * (pairs.filter(([, b]) => b === l).length / n), 0);
  return pe === 1 ? NaN : (po - pe) / (1 - pe);
}

const pct = (x: number) => (Number.isFinite(x) ? `${(x * 100).toFixed(1)}%` : "n/a");
const fmt = (x: number) => Math.round(x).toLocaleString("en-US");
const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN);

/** Per arm: codex's score overall and by type, the Claude judge's beside it, and how often the two agree per rubric item. */
export function codexSummary(answers: Judgeable[], lines: JudgedLine[], o: { model: string; each: boolean }): string {
  const verdict = new Map<string, { score: number; items: ItemScore[] }>();
  for (const l of lines) for (const [k, v] of Object.entries(l.verdicts ?? {})) verdict.set(`${l.questionId}|${k}`, v);
  const rows = answers
    .filter((a) => !a.outage)
    .map((a) => {
      const v = verdict.get(`${a.questionId}|${keyOf(a)}`);
      const items = claudeItems(a);
      return {
        a,
        codex: needsCall(a) ? v?.score : 0,
        codexItems: v?.items,
        // A failed answer is 0 for both judges, as run.ts scoreOf has it; otherwise only answers the Claude judge scored.
        claude: a.error || items ? (a.score ?? (a.pass ? 1 : 0)) : undefined,
        claudeItems: items,
      };
    });
  const arms = [...new Set(rows.map((r) => r.a.arm))];
  const types = [...new Set(rows.map((r) => r.a.type))].sort();
  const table = arms.map((arm) => {
    const mine = rows.filter((r) => r.a.arm === arm);
    const scored = mine.filter((r) => r.codex !== undefined);
    const both = scored.filter((r) => r.claude !== undefined);
    const pairs = mine.flatMap((r) => (r.codexItems && r.claudeItems?.length === r.codexItems.length ? r.codexItems.map((x, i) => [x.score, r.claudeItems![i]!] as [number, number]) : []));
    const agree = pairs.filter(([x, y]) => x === y).length / (pairs.length || NaN);
    const vs = both.length ? `${pct(mean(both.map((r) => r.codex!)))} vs ${pct(mean(both.map((r) => r.claude!)))} (${both.length})` : "n/a";
    return `| ${arm} | ${scored.length} | ${pct(mean(scored.map((r) => r.codex!)))} | ${vs} | ${pairs.length} | ${pct(agree)} | ${Number.isFinite(cohensKappa(pairs)) ? cohensKappa(pairs).toFixed(2) : "n/a"} | ${mine.length - scored.length} |`;
  });
  const byType = types.map((t) => {
    const cells = arms.map((arm) => {
      const r = rows.filter((x) => x.a.arm === arm && x.a.type === t);
      const c = r.filter((x) => x.codex !== undefined);
      const cl = r.filter((x) => x.claude !== undefined);
      return c.length ? `${pct(mean(c.map((x) => x.codex!)))}${cl.length ? ` (${pct(mean(cl.map((x) => x.claude!)))})` : ""}` : "n/a";
    });
    return `| ${t} | ${cells.join(" | ")} |`;
  });
  const calls = lines.filter((l) => l.usage);
  const u = calls.reduce((s, l) => ({ input: s.input + l.usage!.input, cached: s.cached + l.usage!.cached, output: s.output + l.usage!.output, reasoning: s.reasoning + l.usage!.reasoning }), { input: 0, cached: 0, output: 0, reasoning: 0 });
  const models = [...new Set(calls.map((l) => l.model ?? l.requestedModel))].join(", ") || o.model;
  const failed = lines.filter((l) => l.error).length;
  return [
    `# BEAM, rejudged by ${models} through Codex`,
    "",
    `Judge: ${models} through \`codex exec\` on a ChatGPT plan, at low reasoning effort, not BEAM's GPT-4.1 mini. BEAM's rubric guidance word for word, but ${o.each ? "one call per answer with all its rubric items" : "one call per question with all its rubric items and every arm's answer, labeled A, B, C... in an order shuffled per question so the judge can't tell arms apart"}, where BEAM makes one call per rubric item. Scores are BEAM's (each item 1, 0.5 or 0, averaged per question); a failed or empty answer scores 0 without a call, and answers lost to an outage are left out. The Claude judge's score is whatever each answers.jsonl recorded.`,
    "",
    "| Arm | Answers scored | Codex score | Codex vs Claude judge, same answers (n) | Rubric items both judged | Exact agreement | Cohen's kappa (0, 0.5, 1) | Not scored by codex |",
    "| --- | --- | --- | --- | --- | --- | --- | --- |",
    ...table,
    "",
    "By type, codex score (Claude judge's in brackets):",
    "",
    `| Type | ${arms.join(" | ")} |`,
    `| --- | ${arms.map(() => "---").join(" | ")} |`,
    ...byType,
    "",
    `Codex usage: ${calls.length} calls${failed ? ` (${failed} failed, retried on the next run)` : ""}; input ${fmt(u.input)} tokens, ${fmt(u.cached)} of them cached (${pct(u.cached / (u.input || NaN))}); output ${fmt(u.output)}, ${fmt(u.reasoning)} of them reasoning. Per call: ${fmt(u.input / (calls.length || 1))} in, ${fmt(u.output / (calls.length || 1))} out.`,
    "",
  ].join("\n");
}

/** answers.jsonl files (or the folders holding them) from either runner, with an arm name that two files share made unique by its folder. */
export function loadAnswerFiles(paths: string[]): Judgeable[] {
  const loaded = paths.map((p) => {
    const file = existsSync(p) && statSync(p).isDirectory() ? join(p, "answers.jsonl") : p;
    if (!existsSync(file)) throw new Error(`No answers at ${file}.`);
    const answers = readFileSync(file, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as Judgeable);
    return { folder: basename(dirname(file)), answers };
  });
  const seen = new Map<string, number>();
  for (const f of loaded) for (const arm of new Set(f.answers.map((a) => a.arm))) seen.set(arm, (seen.get(arm) ?? 0) + 1);
  return loaded.flatMap((f) => f.answers.map((a) => ((seen.get(a.arm) ?? 0) > 1 ? { ...a, arm: `${f.folder}:${a.arm}` } : a)));
}

/** The BEAM questions those answers ask, from evals/data/beam/<split>.jsonl, the split read off each question's id. */
export function beamQuestionsFor(answers: Judgeable[], dataDir: string): Map<string, Question> {
  const splits = new Set(answers.map((a) => /^beam-([^-]+)-/.exec(a.questionId)?.[1]));
  if (splits.has(undefined)) throw new Error("The codex judge scores BEAM answers only: some question ids don't start with beam-<split>-.");
  const byId = new Map<string, Question>();
  for (const split of splits) {
    const file = join(dataDir, `${split}.jsonl`);
    if (!existsSync(file)) throw new Error(`No BEAM data at ${file}. Run python3 evals/scripts/prep-beam.py ${split} first.`);
    for (const q of loadBeamFile(file).flatMap(beamQuestions)) byId.set(q.id, q);
  }
  const missing = [...new Set(answers.map((a) => a.questionId))].filter((id) => !byId.has(id));
  if (missing.length) throw new Error(`No BEAM question ${missing.slice(0, 5).join(", ")}${missing.length > 5 ? "..." : ""} in ${dataDir}.`);
  return byId;
}
