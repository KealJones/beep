// `beep eval <command>`: recall, estimate, run. See evals/README.md.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { forProfile, Bm25, buildPacket, contentWords, estimateTokens, PROFILES, profileByName, recall, searchHistory, splitIntoSegments, type Profile, type Segment } from "@beep/core";
import { ARMS, askedAt, DEFAULT_ARMS, firstMessages, readerSystem, type ArmName } from "./arms.ts";
import { READER_TOOLS } from "./tools.ts";
import { recallChart, type Series } from "./chart.ts";
import { EstimatingModel } from "./estimate.ts";
import { heldOutSplit, loadLongMemEval, stratifiedSlice, type Question } from "./longmemeval.ts";
import { loadLocomo, loadLocomoAll } from "./locomo.ts";
import { AnthropicModel, PRICES } from "./model.ts";
import { packetRecall, readableRecall } from "./recall.ts";
import { embedderFor } from "./embedder.ts";
import { bootstrap, runEval, summarize, summaryTable, writeSummary, type Answer, type RunOptions } from "./run.ts";
import { badQueryQuestions, badQueryTable, checkCases, loadCases, type CaseCheck } from "./bad-query.ts";
import { clozeQuestions, draftQuestions, handQuestions, loadCandidates, loadHandWritten, loadPicked, padChat } from "./real-chats.ts";
import { SubagentModel } from "./subagent.ts";
import { DEFAULT_MODEL, DEFAULT_URL, LFM3_GGUF, LOCAL_APIS, localReader, type LocalApi } from "./local.ts";
import { BEAM_SEED, BEAM_SPLITS, beamOrder, beamQuestions, loadBeamFile, pickConversations } from "./beam.ts";
import { ClaudeCliModel, claudeVersion } from "./claude-cli.ts";
import { beamQuestionsFor, codexJudgeAnswers, codexLogin, DEFAULT_CODEX_MODEL, loadAnswerFiles } from "./codex-judge.ts";

const ROOT = new URL("../..", import.meta.url).pathname;
const DATA = join(ROOT, "evals/data/longmemeval/longmemeval_s_cleaned.json");
const SLICE = join(ROOT, "evals/slices/longmemeval-s-dev50.json");
const HELD_OUT_SLICE = join(ROOT, "evals/slices/longmemeval-s-heldout100.json");
const BAD_QUERY = join(ROOT, "evals/sets/bad-query/cases.json");
const SETS = ["longmemeval", "bad-query", "real-chats", "locomo", "locomo-all", "beam"];
const BEAM_DATA = join(ROOT, "evals/data/beam");
const RESULTS = join(ROOT, "evals/results");
const LOCOMO = join(ROOT, "evals/data/locomo/locomo10.json");
const PROFILE_NAMES = Object.values(PROFILES).map((p) => p.name);
const COST_CAVEATS = "Cost caveats: a model with a long-prompt price (Haiku 5.5, past 100K tokens) bills every full-history call at it; prompt caching isn't modeled, though in a long chat a cached history costs about a tenth; each question pays for its own compaction summaries, which a real chat spreads over many turns.";
const SWEEP = [1000, 1500, 2000, 2500, 3000, 4000, 6000, 8000];

const usage = `Usage: beep eval <command> [options]

Commands:
  recall     Free check: is each question's evidence in the packet? No model calls. With --set bad-query, checks
             that every case's prefetched query misses its evidence and the original question finds it.
  estimate   Dry run of the arms with a stand-in model, to price a real run.
  run        Answer and judge the set's questions. --backend subagent (default) runs on a Claude plan through
             subagents; --backend api uses ANTHROPIC_API_KEY and stops if the estimate passes --max-cost;
             --backend local runs LFM3 1.7B on llama.cpp, Ollama or LM Studio as the reader (free; the judge is
             the API unless --judge-backend none); --backend claude-cli runs reader and judge through
             Claude Code's \`claude -p\` on a Claude plan, priced at list prices from the tokens it reports.
  rejudge    Judge existing BEAM answers again with codex, running no reader: eval rejudge --judge-backend codex
             <answers.jsonl or run folder>... --out <dir>. Takes answers.jsonl from eval run and from
             evals/beam/session.ts alike; every arm's answer to a question goes in one codex call. Writes
             judged-codex.jsonl and summary-codex.md (codex beside the Claude judge, with their agreement).

Options:
  --set <name>         longmemeval (default), bad-query (dev questions reworded so the packet's prefetched search
                       misses; api backend only), real-chats (needs --chats) or locomo (LoCoMo conv-26's 152
                       questions as the MemoryTax paper ran them; evals/scripts/fetch-locomo.sh) or locomo-all
                       (all ten LoCoMo conversations as one ~244K-token history; --limit picks a fixed spread, default 100)
                       or beam (BEAM, from evals/scripts/prep-beam.py; --split 100K, 500K or 1M, default 100K;
                       --limit n takes the first n conversations in the order seeded with ${BEAM_SEED})
  --conversations <ids> beam: these conversation ids (comma-separated) instead of the seeded pick
  --types <names>      beam: only these question types (comma-separated, e.g. event_ordering,summarization)
  --chats <dir>        real-chats: the unzipped private chats (picked/*.json, pain/candidates.jsonl, questions.jsonl)
  --questions <kind>   real-chats: hand (questions.jsonl, the default when it exists) or cloze (built from the chats)
  --draft              real-chats: write questions.draft.jsonl, stubs from the pain-mined moments to hand-write
  --pad-to <tokens>    real-chats: pad each chat with filler to this size first, to price a run on the synthetic fixture
  --profile <name>     Model profile: ${PROFILE_NAMES.join(", ")} (recall runs all of them by default; others default to claude)
  --data <path>        LongMemEval_S file (default evals/data/longmemeval/longmemeval_s_cleaned.json)
  --arms <list>        Arms for estimate/run (default ${DEFAULT_ARMS.join(",")}; also ${ARMS.filter((a) => !DEFAULT_ARMS.includes(a)).join(",")})
  --reader <model>     Reader model (default claude-haiku-5-5)
  --judge <model>      Judge model (default claude-opus-5-5)
  --split <name>       dev (default, the 50 tuning questions) or held-out (the rest minus any that share evidence with dev and the 100 the held-out recall check saw: 337, for headline numbers)
  --limit <n>          A smaller stratified pick of the split
  --repeats <n>        Run every question n times; intervals then cover run-to-run noise (default 1)
  --backend <name>     subagent (default), api, local, or claude-cli
  --concurrency <n>    claude-cli: answers at a time (default 1)
  --claude <bin>       claude-cli: the Claude Code binary to run (default claude), like a build logged in to another account
  --local-api <name>   With --backend local: ${LOCAL_APIS.join(", ")} (default llamacpp)
  --local-url <url>    The server (default ${Object.entries(DEFAULT_URL).map(([k, v]) => `${v} for ${k}`).join(", ")})
  --local-model <name> The model's name in Ollama or LM Studio (default ${DEFAULT_MODEL}; llama.cpp ignores it)
  --judge-backend <b>  api (default: the judge on ANTHROPIC_API_KEY, or on claude -p with --backend claude-cli), none (keep
                       the answers, judge nothing, spend nothing) or codex (beam only: GPT through the Codex CLI on a
                       ChatGPT plan, one call per question once every answer is in; see codex-judge.ts)
  --judge-model <m>    codex judge's model (default ${DEFAULT_CODEX_MODEL})
  --judge-each         codex judge: one call per answer instead of every arm's answer to a question in one call
  --no-tools           No search tool for any arm (the subagent backend can now answer with tool calls too)
  --out <dir>          Where a run writes its prompts, answers and summary
  --max-cost <usd>     Refuse an API run whose estimate is higher, and stop starting new answers once a run has spent it (default 5)`;

const OPTIONS = {
  profile: { type: "string" },
  data: { type: "string", default: DATA },
  set: { type: "string", default: "longmemeval" },
  chats: { type: "string" },
  questions: { type: "string" },
  draft: { type: "boolean", default: false },
  "pad-to": { type: "string" },
  arms: { type: "string" },
  reader: { type: "string", default: "claude-haiku-5-5" },
  judge: { type: "string", default: "claude-opus-5-5" },
  split: { type: "string", default: "dev" },
  limit: { type: "string" },
  repeats: { type: "string", default: "1" },
  backend: { type: "string", default: "subagent" },
  claude: { type: "string", default: "claude" },
  "local-api": { type: "string", default: "llamacpp" },
  "local-url": { type: "string" },
  "local-model": { type: "string", default: DEFAULT_MODEL },
  "judge-backend": { type: "string", default: "api" },
  "no-tools": { type: "boolean", default: false },
  out: { type: "string" },
  "max-cost": { type: "string", default: "5" },
  conversations: { type: "string" },
  types: { type: "string" },
  concurrency: { type: "string", default: "1" },
  "judge-model": { type: "string", default: DEFAULT_CODEX_MODEL },
  "judge-each": { type: "boolean", default: false },
} as const;

export async function main(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: OPTIONS });
  const command = positionals[0];
  if (command === "rejudge") return rejudge(positionals.slice(1), values);
  if (!command || !["recall", "estimate", "run"].includes(command)) {
    console.log(usage);
    return command ? 1 : 0;
  }
  const picked = values.profile ? profileByName(values.profile) : undefined;
  if (values.profile && !picked) {
    console.error(`No profile named ${values.profile}. Profiles: ${PROFILE_NAMES.join(", ")}`);
    return 1;
  }
  if (!SETS.includes(values.set)) {
    console.error(`Unknown set ${values.set}: use ${SETS.join(", ")}.`);
    return 1;
  }
  if (values.set !== "longmemeval" && values.set !== "beam" && (values.split !== "dev" || (values.limit && values.set !== "locomo-all"))) {
    console.error(`--split and --limit are for the longmemeval set; ${values.set} has its own questions.`);
    return 1;
  }
  if (values.set === "bad-query" && values["no-tools"]) {
    console.error("The bad-query set measures whether the reader searches again, so it can't run with --no-tools. Nothing was run.");
    return 1;
  }
  if (values.set === "real-chats") return realChats(command, values, picked);
  if (values.set === "beam") return beam(command, values, picked);
  if (values.set === "locomo-all") {
    if (!existsSync(LOCOMO)) {
      console.error(`No LoCoMo data at ${LOCOMO}. Run evals/scripts/fetch-locomo.sh first.`);
      return 1;
    }
    if (command === "recall") {
      console.error("Recall is a LongMemEval tuning check; run eval run or estimate on locomo-all.");
      return 1;
    }
    // A fixed spread of the 1,540 questions: ordered by a hash of the id, so every run (and every arm) gets the same ones.
    const all = loadLocomoAll(LOCOMO);
    const hash = (id: string) => [...id].reduce((h, c) => Math.imul(h ^ c.charCodeAt(0), 16777619) >>> 0, 2166136261);
    const n = values.limit ? Number(values.limit) : 100;
    const picked2 = [...all].sort((a, b) => hash(a.id) - hash(b.id)).slice(0, n);
    return armsCommand(command, values, picked, picked2, { name: `LoCoMo, all 10 conversations as one history (${picked2.length} of 1,540 questions)`, arms: ["packet", "compaction"], estimateFile: () => undefined, subagentOut: (p) => join(RESULTS, "smoke", p) });
  }
  if (values.set === "locomo") {
    if (!existsSync(LOCOMO)) {
      console.error(`No LoCoMo data at ${LOCOMO}. Run evals/scripts/fetch-locomo.sh first.`);
      return 1;
    }
    if (command === "recall") {
      console.error("Recall is a LongMemEval tuning check; run eval run or estimate on locomo.");
      return 1;
    }
    // Scored once, never tuned on: the settings are whatever the profile ships.
    return armsCommand(command, values, picked, loadLocomo(LOCOMO), { name: "LoCoMo conv-26 (152 questions, as in MemoryTax)", arms: ["packet", "full"], estimateFile: () => undefined, subagentOut: (p) => join(RESULTS, "smoke", p) });
  }
  if (!existsSync(values.data)) {
    console.error(`No LongMemEval data at ${values.data}. Run evals/scripts/fetch-longmemeval.sh first.`);
    return 1;
  }

  console.error("Loading LongMemEval_S...");
  if (!["dev", "held-out"].includes(values.split)) {
    console.error(`Unknown split ${values.split}: use dev or held-out.`);
    return 1;
  }
  if (values.split === "held-out" && command === "recall") {
    console.error("Recall is a tuning check, so it runs on dev only.");
    return 1;
  }
  const all = loadLongMemEval(values.data);
  if (values.set === "bad-query") return badQuery(command, values, picked, all);
  let dev = devSlice(all);
  if (values.split === "held-out") {
    // Held-out shares no evidence with dev (siblings and identical chats are grouped), so tuning on dev can't leak into it.
    const { questions, excluded, seen } = headlineHeldOut(all, dev);
    console.error(`Held-out: ${questions.length} questions; ${excluded} more share evidence with dev and ${seen} were seen by the held-out recall check, all left out.`);
    dev = questions;
  }
  // A stratified pick, so a short run isn't all one easy question type.
  if (values.limit) {
    const limit = Number(values.limit);
    if (!Number.isInteger(limit) || limit < 1) {
      console.error("--limit must be a whole number of 1 or more.");
      return 1;
    }
    dev = stratifiedSlice(dev, limit, 1).dev;
  }

  if (command === "recall") {
    const profiles = picked ? [picked] : Object.values(PROFILES);
    const { report, chart } = recallReport(dev, profiles);
    // Only the full dev slice with every profile is the committed report; anything narrower just prints.
    if (!picked && !values.limit) {
      mkdirSync(RESULTS, { recursive: true });
      writeFileSync(join(RESULTS, "longmemeval-s-dev50-recall.md"), report);
      writeFileSync(join(RESULTS, "longmemeval-s-dev50-recall.svg"), chart);
    }
    console.log(report);
    return 0;
  }

  return armsCommand(command, values, picked, dev, {
    name: `LongMemEval_S ${values.split}`,
    arms: DEFAULT_ARMS,
    // Only the full dev slice is the committed estimate; other splits and picks just print.
    estimateFile: (p) => (values.split === "dev" && !values.limit && values.repeats === "1" ? join(RESULTS, `longmemeval-s-dev50-estimate-${p}.md`) : undefined),
    subagentOut: (p) => join(RESULTS, "smoke", p),
  });
}

type Values = ReturnType<typeof parseArgs<{ options: typeof OPTIONS; allowPositionals: true }>>["values"];

interface SetRun {
  /** What the questions are, for report headers. */
  name: string;
  /** Arms run when --arms isn't given. */
  arms: ArmName[];
  /** Where estimate writes its report, by profile name; undefined prints only. */
  estimateFile: (profile: string) => string | undefined;
  /** Where the subagent backend writes by default; undefined refuses that backend. */
  subagentOut?: (profile: string) => string;
  /** More summary below the arms table, from the answers. */
  extra?: (answers: Answer[], profile: Profile) => string;
}

/** estimate and run, the same for every set: the arms, the cost check, the backends and the summary. */
async function armsCommand(command: string, values: Values, picked: Profile | undefined, dev: Question[], set: SetRun): Promise<number> {
  const local = values.backend === "local";
  // The app runs LFM3 on the small-local profile (Auto picks it by the model's size).
  const chosen = picked ?? (local ? PROFILES.smallLocal : PROFILES.claude);
  // Every arm gets the same tools, so turning them off turns them off for all.
  const profile: Profile = values["no-tools"] ? { ...chosen, maxToolRounds: 0 } : chosen;
  const tools = profile.maxToolRounds ? `up to ${profile.maxToolRounds} searches per arm` : "no tools for any arm";
  const arms = (values.arms?.split(",") ?? set.arms) as ArmName[];
  const repeats = Number(values.repeats);
  const unknown = arms.filter((a) => !ARMS.includes(a));
  // An unpriced model would make every estimate $0 and slip past --max-cost, so it stops here.
  const judged = values["judge-backend"] === "api";
  const codex = values["judge-backend"] === "codex";
  if (!["api", "none", "codex"].includes(values["judge-backend"])) {
    console.error(`Unknown judge backend ${values["judge-backend"]}: use api, none or codex.`);
    return 1;
  }
  if (codex && (!dev.every((q) => q.rubric?.length) || (command === "run" && values.backend === "subagent"))) {
    console.error("--judge-backend codex scores BEAM's rubric (--set beam) after every answer is in, so it doesn't run with the subagent backend. Nothing was run.");
    return 1;
  }
  if (codex && command === "run") {
    try {
      console.error(`Codex judge ${values["judge-model"]}: ${codexLogin()}`);
    } catch (e) {
      console.error(`${(e as Error).message} Nothing was run.`);
      return 1;
    }
  }
  const unpriced = [...(local ? [] : [values.reader]), ...(judged ? [values.judge] : [])].filter((m) => !PRICES[m]);
  if (unpriced.length) {
    console.error(`No price for ${unpriced.join(" or ")}: add it to PRICES in evals/src/model.ts. Nothing was run.`);
    return 1;
  }
  if (unknown.length || !Number.isInteger(repeats) || repeats < 1) {
    console.error(unknown.length ? `Unknown arm ${unknown.join(", ")}: use ${ARMS.join(", ")}.` : `--repeats must be a whole number of 1 or more.`);
    return 1;
  }
  if (local) {
    // The arms that run the reader in the app's window. `full` and compaction are goal posts with more than 6K of
    // history (and compaction would need LFM3 as its summarizer), so they stay on the API.
    const off = arms.filter((a) => !a.startsWith("packet") && a !== "bare");
    if (off.length) {
      console.error(`--backend local runs packet, its variants and bare, not ${off.join(", ")}. Nothing was run.`);
      return 1;
    }
    if (!LOCAL_APIS.includes(values["local-api"] as LocalApi)) {
      console.error(`Unknown local API ${values["local-api"]}: use ${LOCAL_APIS.join(", ")}.`);
      return 1;
    }
  }
  const codexJudge = codex ? { model: values["judge-model"], each: values["judge-each"] } : undefined;
  const base = { arms, reader: local ? "lfm3-1.7b" : values.reader, judgeModel: values.judge, profile, concurrency: 4, repeats, judged, codexJudge };
  // A local reader costs nothing, so it's estimated as Haiku only to size the judge's prompts; only the judge's share counts.
  const estimate = summarize(await runEval(dev, { ...base, ...(local ? { reader: "claude-haiku-5-5" } : {}), model: new EstimatingModel(true), codexJudge: undefined }), arms);
  const estimatedTotal = estimate.reduce((a, r) => a + r.totalCost, 0);
  const estimateErrors = estimate.reduce((a, r) => a + r.errors, 0);
  if (estimateErrors) {
    console.error(`The estimate failed on ${estimateErrors} answers, so its total can't be trusted. Nothing was run.`);
    return 1;
  }

  if (command === "estimate") {
    // The cap uses the ceiling. The no-search floor shows how much of the gap between arms is the ceiling's assumption.
    const floor = summarize(await runEval(dev, { ...base, model: new EstimatingModel(false), codexJudge: undefined }), arms);
    const floorTotal = floor.reduce((a, r) => a + r.totalCost, 0);
    const report = [
      `# Cost estimate: ${dev.length} ${set.name} questions × ${repeats} run(s), ${profile.name} profile`,
      `Reader ${values.reader}, judge ${values.judge}. Token counts are estimates (about 3.5 characters per token). A real run lands between the two tables: readers search when they need to, not always or never. The --max-cost check uses the ceiling. ${COST_CAVEATS}`,
      `## Ceiling: every arm that can search uses every search it's allowed. Total **$${estimatedTotal.toFixed(2)}**`,
      summaryTable(estimate, false),
      `## Floor: no arm searches. Total **$${floorTotal.toFixed(2)}**`,
      summaryTable(floor, false),
    ].join("\n\n");
    const file = set.estimateFile(profile.name);
    if (file) writeFileSync(file, `${report}\n`);
    console.log(report);
    return 0;
  }

  if (values.backend === "subagent") {
    if (!set.subagentOut) {
      console.error(`The ${set.name} set needs the search tool, so it runs on --backend api only. Nothing was run.`);
      return 1;
    }
    const outDir = values.out ?? set.subagentOut(profile.name);
    const model = new SubagentModel(outDir);
    const answers = await runEval(dev, { ...base, model, concurrency: 1 });
    const waiting = answers.filter((a) => a.error?.includes("Pending")).length;
    if (waiting) {
      console.log(`${waiting} answers wait on subagents. Answer each file in ${join(outDir, "pending")} into ${join(outDir, "answers")} under the same name, then run this again.`);
      return 2;
    }
    const rows = summarize(answers, arms);
    writeFileSync(join(outDir, "answers.jsonl"), answers.map((a) => JSON.stringify(a)).join("\n") + "\n");
    writeSummary(
      outDir,
      rows,
      `# Smoke run: ${dev.length} ${set.name} questions, ${profile.name} profile\n\nBackend: subagents on a Claude plan, reader ${values.reader}, judge ${values.judge}, ${tools}. Token counts are estimates of the prompt alone. Cost and latency are not comparable with API runs, and this sample is small.`,
      true,
      answers,
    );
    console.log(summaryTable(rows));
    return 0;
  }
  if (values.backend === "claude-cli") return runClaudeCli(dev, base, { name: set.name, judged, out: values.out, concurrency: values.concurrency, estimate: estimatedTotal, bin: values.claude });
  if (local) return runLocal(dev, base, { api: values["local-api"] as LocalApi, url: values["local-url"], model: values["local-model"], judged, maxCost: values["max-cost"], out: values.out, split: values.split, judgeEstimate: estimate.reduce((a, r) => a + r.judgeCostPerQuestion * r.questions, 0) });
  if (values.backend !== "api") {
    console.error(`Unknown backend ${values.backend}: use subagent, api, local or claude-cli.`);
    return 1;
  }
  if (!process.env.ANTHROPIC_API_KEY) {
    console.error("ANTHROPIC_API_KEY isn't set, so there's no real run. `beep eval recall` and `estimate` work without it.");
    return 1;
  }
  const maxCost = Number(values["max-cost"]);
  if (!Number.isFinite(maxCost) || maxCost < 0) {
    console.error(`--max-cost must be a number of dollars, like 2. Got "${values["max-cost"]}". Nothing was run.`);
    return 1;
  }
  if (estimatedTotal > maxCost) {
    console.error(`Estimated $${estimatedTotal.toFixed(2)} is over --max-cost $${maxCost}. Nothing was run.`);
    return 1;
  }
  const outDir = values.out ?? join(ROOT, "evals/runs", new Date().toISOString().replace(/[:.]/g, "-"));
  const opts: RunOptions = { ...base, model: new AnthropicModel(), outDir, maxCost };
  const answers = await runEval(dev, opts);
  const rows = summarize(answers, arms);
  const planned = dev.length * arms.length * repeats;
  const stopped = answers.length < planned ? ` **Stopped at the --max-cost cap after ${answers.length} of ${planned} answers, so arms may cover different questions; trust only the paired tables.**` : "";
  if (stopped) console.error(stopped.replaceAll("**", "").trim());
  writeSummary(
    outDir,
    rows,
    `# ${set.name} run: ${dev.length} questions × ${values.repeats} run(s), ${profile.name} profile\n\nBackend: Anthropic API. Reader ${values.reader}, ${judged ? `judge ${values.judge} reading LongMemEval's own judge prompts` : codex ? `judged by ${values["judge-model"]} through Codex (summary-codex.md)` : "**not judged**"}, ${tools}. ${COST_CAVEATS}${stopped}${set.extra ? `\n\n${set.extra(answers, profile)}` : ""}`,
    judged,
    answers,
  );
  console.log(summaryTable(rows, judged));
  console.error(`Answers and summary in ${outDir}`);
  return 0;
}

/**
 * LFM3 1.7B as the reader on a local server, through core's localProvider as in the app; the judge on the API or none.
 * One answer at a time, since the server runs one model, as Tilde does.
 */
async function runLocal(
  dev: Question[],
  base: Omit<RunOptions, "model">,
  o: { api: LocalApi; url?: string; model: string; judged: boolean; maxCost: string; out?: string; split: string; judgeEstimate: number },
): Promise<number> {
  const maxCost = Number(o.maxCost);
  if (o.judged) {
    if (!process.env.ANTHROPIC_API_KEY) {
      console.error("ANTHROPIC_API_KEY isn't set, so the judge can't run. Add --judge-backend none to keep the answers without judging.");
      return 1;
    }
    if (!Number.isFinite(maxCost) || maxCost < 0) {
      console.error(`--max-cost must be a number of dollars, like 0.5. Got "${o.maxCost}". Nothing was run.`);
      return 1;
    }
    if (o.judgeEstimate > maxCost) {
      console.error(`The judge is estimated at $${o.judgeEstimate.toFixed(2)}, over --max-cost $${maxCost}. Nothing was run.`);
      return 1;
    }
  }
  const url = o.url ?? DEFAULT_URL[o.api];
  const outDir = o.out ?? join(ROOT, "evals/runs", `lfm3-${o.api}-${new Date().toISOString().replace(/[:.]/g, "-")}`);
  console.error(`Reader: ${LFM3_GGUF.name} on ${o.api} at ${url}. Judge: ${o.judged ? base.judgeModel : "none"}. Writing to ${outDir}`);
  const opts: RunOptions = {
    ...base,
    provider: localReader({ api: o.api, url, model: o.model }),
    model: o.judged ? new AnthropicModel() : new EstimatingModel(false),
    judged: o.judged,
    concurrency: 1,
    outDir,
    ...(o.judged ? { maxCost } : {}),
  };
  const answers = await runEval(dev, opts);
  const rows = summarize(answers, base.arms);
  const seconds = base.arms.map((arm) => {
    const mine = answers.filter((a) => a.arm === arm);
    const s = mine.reduce((t, a) => t + a.calls.filter((c) => c.purpose === "reader").reduce((x, c) => x + c.latencyMs, 0), 0) / 1000 / (mine.length || 1);
    const chains = mine.reduce((t, a) => t + (a.chains ?? 0), 0);
    return `${arm} ${s.toFixed(1)} s an answer, ${chains} fresh ${chains === 1 ? "context" : "contexts"}`;
  });
  const planned = dev.length * base.arms.length * (base.repeats ?? 1);
  const stopped = answers.length < planned ? ` **Stopped at the --max-cost cap after ${answers.length} of ${planned} answers; trust only the paired tables.**` : "";
  writeSummary(
    outDir,
    rows,
    `# LongMemEval_S ${o.split} run: ${dev.length} questions × ${base.repeats ?? 1} run(s), ${base.profile.name} profile, LFM3 1.7B reader

Reader: ${LFM3_GGUF.name} (${LFM3_GGUF.file}, the app's file) through core's localProvider on ${o.api}, ${base.profile.maxToolRounds ? `up to ${base.profile.maxToolRounds} searches per context` : "no tools"}. Reader time: ${seconds.join("; ")}. ${o.judged ? `Judge ${base.judgeModel} reading LongMemEval's own judge prompts.` : "**Not judged** (--judge-backend none): the answers are in answers.jsonl."}${stopped}`,
    o.judged,
    answers,
  );
  console.log(summaryTable(rows, o.judged));
  console.error(`Answers and summary in ${outDir}`);
  return 0;
}

/**
 * Reader and judge through `claude -p` on a Claude plan (claude-cli.ts). Nothing is billed to an API key; the cost columns
 * price the tokens Claude Code reports at list prices, and Claude Code's own estimate is summed beside them.
 */
async function runClaudeCli(dev: Question[], base: Omit<RunOptions, "model">, o: { name: string; judged: boolean; out?: string; concurrency: string; estimate: number; bin: string }): Promise<number> {
  const concurrency = Number(o.concurrency);
  if (!Number.isInteger(concurrency) || concurrency < 1) {
    console.error("--concurrency must be a whole number of 1 or more.");
    return 1;
  }
  const version = claudeVersion(o.bin);
  if (!version) {
    console.error(`No \`${o.bin}\` on PATH. Install Claude Code (or pass --claude with yours), run it once and log in with your Claude plan, then run this again.`);
    return 1;
  }
  const outDir = o.out ?? join(ROOT, "evals/runs", `claude-cli-${new Date().toISOString().replace(/[:.]/g, "-")}`);
  const judgeName = o.judged ? base.judgeModel : base.codexJudge ? `${base.codexJudge.model} through Codex` : "none";
  console.error(`Claude Code ${version}, reader ${base.reader}, judge ${judgeName}, ${concurrency} at a time. List-price estimate $${o.estimate.toFixed(2)} (not billed: the plan's usage limits apply instead). Writing to ${outDir}`);
  const model = new ClaudeCliModel({ bin: o.bin });
  const answers = await runEval(dev, { ...base, model, judged: o.judged, concurrency, outDir });
  if (model.fatal) {
    console.error(model.fatal.message);
    return 1;
  }
  const rows = summarize(answers, base.arms);
  const reported = answers.reduce((t, a) => t + a.calls.reduce((c, x) => c + (x.reused ? 0 : (x.reportedCost ?? 0)), 0), 0);
  writeSummary(
    outDir,
    rows,
    `# ${o.name} run: ${dev.length} questions × ${base.repeats ?? 1} run(s), ${base.profile.name} profile\n\nBackend: \`claude -p\` (Claude Code ${version}) on a Claude plan, not billed per token. Reader ${base.reader}, judge ${judgeName}${base.codexJudge ? " (summary-codex.md)" : ""}. Arm cost is the list price of the tokens Claude Code reported, its cache writes and reads included (it writes every prompt to the 1-hour cache, at twice the input price); No cache and All cached price every prompt token as uncached input and as a cache read, so arms compare apart from how the backend caches; Claude Code's own estimate for the run is $${reported.toFixed(2)}.${o.judged || base.codexJudge ? "" : " **Not judged** (--judge-backend none)."}`,
    o.judged,
    answers,
  );
  console.log(summaryTable(rows, o.judged));
  console.error(`Answers and summary in ${outDir}`);
  return 0;
}

/**
 * `eval rejudge`: answers.jsonl files from eval run and beam/session.ts, judged again with codex, no reader run. Every
 * arm's answer to a question goes in one call (--judge-each: one per answer).
 */
async function rejudge(paths: string[], values: Values): Promise<number> {
  if (values["judge-backend"] !== "codex" || !paths.length) {
    console.error("Usage: beep eval rejudge --judge-backend codex <answers.jsonl or run folder>... [--out <dir>] [--judge-model <m>] [--judge-each]");
    return 1;
  }
  try {
    const answers = loadAnswerFiles(paths);
    const questions = beamQuestionsFor(answers, BEAM_DATA);
    const out = resolve(values.out ?? join(ROOT, "evals/runs", `rejudge-codex-${new Date().toISOString().replace(/[:.]/g, "-")}`));
    console.error(`Codex: ${codexLogin()}. ${answers.length} answers to ${new Set(answers.map((a) => a.questionId)).size} questions, arms ${[...new Set(answers.map((a) => a.arm))].join(", ")}; judge ${values["judge-model"]}. Writing to ${out}`);
    console.log(await codexJudgeAnswers(answers, questions, { out, model: values["judge-model"], each: values["judge-each"] }));
    return 0;
  } catch (e) {
    console.error((e as Error).message);
    return 1;
  }
}

/** BEAM (beam.ts): one split, its conversations picked by --conversations or the seeded order. Never tuned on, so no recall. */
async function beam(command: string, values: Values, picked: Profile | undefined): Promise<number> {
  const split = values.split === "dev" ? "100K" : values.split;
  if (!(BEAM_SPLITS as readonly string[]).includes(split)) {
    console.error(`Unknown BEAM split ${split}: use ${BEAM_SPLITS.join(", ")}.`);
    return 1;
  }
  const file = join(BEAM_DATA, `${split}.jsonl`);
  if (!existsSync(file)) {
    console.error(`No BEAM data at ${file}. Run python3 evals/scripts/prep-beam.py ${split} first.`);
    return 1;
  }
  if (command === "recall") {
    console.error("Recall is a LongMemEval tuning check, and nothing is tuned on BEAM; run eval estimate or run on beam.");
    return 1;
  }
  const limit = values.limit ? Number(values.limit) : undefined;
  if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) {
    console.error("--limit must be a whole number of 1 or more.");
    return 1;
  }
  const all = loadBeamFile(file);
  let conversations;
  try {
    conversations = pickConversations(all, { conversations: values.conversations?.split(",").map((s) => s.trim()).filter(Boolean), limit });
  } catch (e) {
    console.error((e as Error).message);
    return 1;
  }
  console.error(`BEAM-${split}: conversations ${conversations.map((c) => c.conversation_id).join(", ")} (seeded order ${beamOrder(all.map((c) => c.conversation_id)).join(", ")}, seed ${BEAM_SEED}).`);
  const types = values.types?.split(",").map((s) => s.trim()).filter(Boolean);
  const questions = conversations.flatMap(beamQuestions).filter((q) => !types?.length || types.includes(q.type));
  if (!questions.length) {
    console.error(`No questions of type ${types!.join(", ")}.`);
    return 1;
  }
  return armsCommand(command, values, picked, questions, {
    name: `BEAM-${split}`,
    arms: ["packet", "packet-notools"],
    estimateFile: () => undefined,
    subagentOut: (p) => join(ROOT, "evals/runs", `beam-${split}-${p}`),
  });
}

/** The bad-query set: checked free before anything else, so a paid run never starts on a case that doesn't test anything. */
async function badQuery(command: string, values: Values, picked: Profile | undefined, all: Question[]): Promise<number> {
  const profile = picked ?? PROFILES.claude;
  const questions = badQueryQuestions(devSlice(all), loadCases(BAD_QUERY));
  const checks = checkCases(questions, profile);
  const failing = checks.filter((c) => c.kind !== "original" && !(c.misses && c.findable));
  const report = checkReport(checks, profile.name);
  if (command === "recall") {
    writeFileSync(join(RESULTS, `bad-query-check-${profile.name}.md`), report);
    console.log(report);
    return failing.length ? 1 : 0;
  }
  if (failing.length) {
    console.error(`${failing.length} bad-query cases fail the free check (${failing.map((c) => c.id).join(", ")}): see \`beep eval recall --set bad-query\`. Nothing was run.`);
    return 1;
  }
  return armsCommand(command, values, picked, questions, {
    name: "bad-query",
    arms: ["packet"],
    estimateFile: (p) => (values.repeats === "1" ? join(RESULTS, `bad-query-estimate-${p}.md`) : undefined),
    extra: (answers, p) => `## Bad-query: did the reader search again?\n\n${badQueryTable(answers, questions, p)}`,
  });
}

function checkReport(checks: CaseCheck[], profile: string): string {
  const cases = checks.filter((c) => c.kind !== "original");
  const ok = cases.filter((c) => c.misses && c.findable).length;
  return [
    `# Bad-query set: free check, ${profile} profile`,
    "",
    `${ok} of ${cases.length} cases pass: the prefetched search_history call (the app's own query for the message) leaves out every piece of the evidence, and the original question run through the same search brings all of it back. A run refuses to start until every case passes. Controls (the original questions) are listed for reference.`,
    "",
    "| Case | Kind | Prefetched query | Evidence left out of everything sent | Original question finds it |",
    "| --- | --- | --- | --- | --- |",
    ...checks.map((c) => `| ${c.id} | ${c.kind} | ${c.prefetchQuery.replaceAll("|", "\\|")} | ${c.misses ? "yes" : "no"} | ${c.findable ? "yes" : "no"} |`),
    "",
  ].join("\n");
}

/** The real-chat set, from a local folder of the private chats (or the committed synthetic fixture). Never writes them into the repo. */
async function realChats(command: string, values: Values, picked: Profile | undefined): Promise<number> {
  if (!values.chats) {
    console.error("--set real-chats needs --chats <dir>: the unzipped kealjones/beep-eval-chats folder, or evals/sets/real-chats/fixture.");
    return 1;
  }
  const loaded = loadPicked(values.chats);
  if (values.draft) {
    const drafts = draftQuestions(loaded, loadCandidates(values.chats));
    writeFileSync(join(values.chats, "questions.draft.jsonl"), drafts.map((d) => JSON.stringify(d)).join("\n") + "\n");
    console.log(`${drafts.length} stubs in ${join(values.chats, "questions.draft.jsonl")}. Fill in question and answer, drop the rest, and save as questions.jsonl.`);
    return 0;
  }
  const pad = Number(values["pad-to"] ?? 0);
  if (!Number.isFinite(pad) || pad < 0) {
    console.error("--pad-to must be a number of tokens.");
    return 1;
  }
  const chats = pad ? new Map([...loaded].map(([k, c]) => [k, padChat(c, pad)])) : loaded;
  const shift = (key: string) => (chats.get(key)?.turns.length ?? 0) - (loaded.get(key)?.turns.length ?? 0);
  const written = loadHandWritten(values.chats);
  const kind = values.questions ?? (written.length ? "hand" : "cloze");
  if (!["hand", "cloze"].includes(kind) || (kind === "hand" && !written.length)) {
    console.error(kind === "hand" ? `No questions.jsonl in ${values.chats}: write some (--draft helps), or use --questions cloze.` : `Unknown --questions ${kind}: use hand or cloze.`);
    return 1;
  }
  const questions = kind === "hand" ? handQuestions(chats, written.map((w) => ({ ...w, at: w.at === undefined ? undefined : w.at + shift(w.chat) }))) : clozeQuestions(chats);
  if (!questions.length) {
    console.error("No questions came out of these chats.");
    return 1;
  }
  console.error(`${questions.length} ${kind} questions from ${chats.size} chats${pad ? `, each padded to ${pad} tokens with filler` : ""}.`);
  if (command === "recall") {
    const profile = picked ?? PROFILES.claude;
    const runs = recallRuns(questions.filter((q) => q.evidence.turns.length), profile);
    console.log(`${runs.length} questions with labeled evidence, ${profile.name} profile: all evidence in packet ${pct(mean(runs.map((r) => (r.complete ? 1 : 0))))}, mean packet tokens ${fmt(mean(runs.map((r) => r.tokens)))}.`);
    return 0;
  }
  // Only the committed synthetic fixture's estimate is written into the repo; anything from real chats only prints.
  const fixture = resolve(values.chats).startsWith(join(ROOT, "evals/sets/"));
  return armsCommand(command, values, picked, questions, {
    name: `real-chat (${kind}${pad ? `, each chat padded with filler to ${fmt(pad)} tokens` : ""})`,
    arms: ["packet", "compaction", "full"],
    estimateFile: (p) => (fixture && values.repeats === "1" ? join(RESULTS, `real-chats-fixture-estimate-${p}${pad ? `-${pad / 1000}k` : ""}.md`) : undefined),
    subagentOut: (p) => join(ROOT, "evals/runs", `real-chats-${p}`),
  });
}

/** The fixed dev slice. Its question ids are committed, so it never moves even if the picking code changes. */
export function devSlice(all: Question[]): Question[] {
  if (!existsSync(SLICE)) {
    const { dev } = stratifiedSlice(all, 50, 20261125);
    mkdirSync(join(ROOT, "evals/slices"), { recursive: true });
    const note = "50 LongMemEval_S questions, stratified by type with seed 20261125. Tune on these; everything else is held out.";
    writeFileSync(SLICE, JSON.stringify({ note, seed: 20261125, ids: dev.map((q) => q.id) }, null, 2) + "\n");
  }
  const ids: string[] = JSON.parse(readFileSync(SLICE, "utf8")).ids;
  const byId = new Map(all.map((q) => [q.id, q]));
  return ids.map((id) => byId.get(id)!).filter(Boolean);
}

/**
 * The held-out recall slice, picked by a rule fixed before any run: 100 questions from the held-out pool (heldOutSplit
 * against the dev slice), stratified by type with seed 20261130. Its ids are committed like dev's. It's for the one-time
 * check in evals/loop/held-out-check.ts; the other 337 held-out questions stay unseen for headline runs.
 */
export function heldOutSlice(all: Question[], dev: Question[]): Question[] {
  if (!existsSync(HELD_OUT_SLICE)) {
    const { dev: picked } = stratifiedSlice(heldOutSplit(all, dev).heldOut, 100, 20261130);
    const note = "100 LongMemEval_S held-out questions: the held-out pool (everything outside dev that shares no evidence with it), stratified by type with seed 20261130. Rule fixed before any run. Never tune on these.";
    writeFileSync(HELD_OUT_SLICE, JSON.stringify({ note, seed: 20261130, ids: picked.map((q) => q.id) }, null, 2) + "\n");
  }
  const ids: string[] = JSON.parse(readFileSync(HELD_OUT_SLICE, "utf8")).ids;
  const byId = new Map(all.map((q) => [q.id, q]));
  return ids.map((id) => byId.get(id)!).filter(Boolean);
}

/** The held-out split for headline runs: no evidence shared with dev, and none of the 100 the held-out recall check (2026-11-30) saw. */
export function headlineHeldOut(all: Question[], dev: Question[]): { questions: Question[]; excluded: number; seen: number } {
  const { heldOut, excluded } = heldOutSplit(all, dev);
  const seen = new Set(heldOutSlice(all, dev).map((q) => q.id));
  return { questions: heldOut.filter((q) => !seen.has(q.id)), excluded, seen: seen.size };
}

export interface RecallRun {
  q: Question;
  tokens: number;
  sessionRecall: number;
  turnRecall: number;
  complete: boolean;
  turnRecallWithPointers?: number;
  completeWithPointers?: boolean;
  readable?: boolean;
}

// Every LongMemEval_S history (about 140K tokens) is past both profiles' switch points, so the packet always runs.
export function recallRuns(questions: Question[], profile: Profile): RecallRun[] {
  return questions.map((q) => {
    const packet = buildPacket({ history: q.sessions, message: q.question, profile, currentSessionId: q.current, now: askedAt(q), embed: embedderFor(profile) });
    const readable = profile.pointerGate > 0 ? readableRecall(q, packet, profile) : undefined;
    return { q, tokens: packet.tokens, readable, ...packetRecall(q, packet, profile.segmentTokens) };
  });
}

/**
 * The plain-retrieval baseline: BM25 over all words, the same units, top hits until the same ceiling.
 * Same stemmer as the profile, so the comparison isolates the builder. No user-word ranking, cutoff, dedupe, registers or notices. Tokens count the unit text alone, which flatters it slightly.
 */
export function bm25Runs(questions: Question[], profile: Profile): RecallRun[] {
  return questions.map((q) => {
    const index = new Bm25<Segment>();
    for (const s of q.sessions) for (const seg of splitIntoSegments(s, profile.segmentTokens)) index.add(seg, contentWords(seg.turns.map((t) => t.content).join("\n"), profile.stemmer));
    const picked: Segment[] = [];
    const texts: string[] = [];
    let tokens = 0;
    for (const { item } of index.search(contentWords(q.question, profile.stemmer), 1000)) {
      const text = item.turns.map((t) => `${t.role}: ${t.content}`).join("\n");
      const cost = estimateTokens(text);
      if (tokens + cost > profile.packetTokens) continue;
      picked.push(item);
      texts.push(text);
      tokens += cost;
    }
    const segments = picked.map((s) => ({ ...s, confidence: 1, why: "bm25" }));
    return { q, tokens, ...packetRecall(q, { segments, text: texts.join("\n") }, profile.segmentTokens) };
  });
}

/**
 * The reader's real input: system prompt, tool definitions, packet and question, plus one lookup round if it runs one:
 * the larger of a search_history call and a recall with as many gaps as it takes (one search's units, split), each on the question.
 */
function readerInput(q: Question, profile: Profile): { first: number; withSearch: number } {
  const { messages, lookups } = firstMessages("packet", q, profile);
  const text = messages.map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content))).join("\n");
  const tools = profile.maxToolRounds > 0 ? forProfile(READER_TOOLS, profile) : [];
  const first = estimateTokens(readerSystem(q, tools, profile) + (tools.length ? JSON.stringify(tools) : "") + text);
  if (profile.maxToolRounds <= 0) return { first, withSearch: first };
  const find = lookups?.search ?? ((query: string, limit = profile.searchResults) => searchHistory(q.sessions, query, { ...profile, searchResults: limit }, embedderFor(profile)));
  const gaps = Array.from({ length: Math.max(1, profile.searchResults) }, () => q.question);
  const lookup = Math.max(estimateTokens(find(q.question)), estimateTokens(recall(find, gaps, profile.searchResults)));
  return { first, withSearch: first + lookup + 50 };
}

function recallReport(dev: Question[], profiles: Profile[]): { report: string; chart: string } {
  const answerable = dev.filter((q) => !q.abstention);
  const fullTokens = mean(dev.map((q) => estimateTokens(q.sessions.flatMap((s) => s.turns.map((t) => t.content)).join("\n"))));
  const main: string[] = [];
  const paired: string[] = [];
  const input: string[] = [];
  const sweeps: string[] = [];
  const byType: string[] = [];
  const series: Series[] = [];
  const seen = new Map<string, string>();

  for (const profile of profiles) {
    const runs = recallRuns(answerable, profile);
    const complete = mean(runs.map((r) => (r.complete ? 1 : 0)));
    const tokens = mean(runs.map((r) => r.tokens));
    main.push(
      `| ${profile.name} | ${fmt(profile.packetTokens)} | ${pct(mean(runs.map((r) => r.sessionRecall)))} | ${pct(mean(runs.map((r) => r.turnRecall)))} | ${pct(complete)} | ${interval(completes(runs))} | ${fmt(tokens)} | ${fmt(Math.max(...runs.map((r) => r.tokens)))} |`,
    );

    // P15: a pointer to an evidence turn counts as found, needs a read. Shown apart so it can't hide a whole-unit loss.
    if (profile.pointerGate > 0) {
      const withPointers = mean(runs.map((r) => (r.completeWithPointers ? 1 : 0)));
      main.push(`| ${profile.name}: pointers as found | | | ${pct(mean(runs.map((r) => r.turnRecallWithPointers!)))} | ${pct(withPointers)} | | | |`);
      // Strict version: the pointers needed fit the search rounds and each one's query brings its unit back.
      main.push(`| ${profile.name}: readable (pointers open in ${profile.maxToolRounds} searches) | | | | ${pct(mean(runs.map((r) => (r.readable ? 1 : 0))))} | | | |`);
    }

    const base = bm25Runs(answerable, profile);
    const baseComplete = mean(base.map((r) => (r.complete ? 1 : 0)));
    const baseTokens = mean(base.map((r) => r.tokens));
    main.push(
      `| ${profile.name}: plain BM25 top-k | ${fmt(profile.packetTokens)} | ${pct(mean(base.map((r) => r.sessionRecall)))} | ${pct(mean(base.map((r) => r.turnRecall)))} | ${pct(baseComplete)} | ${interval(completes(base))} | ${fmt(baseTokens)} | ${fmt(Math.max(...base.map((r) => r.tokens)))} |`,
    );

    const ours = completes(runs);
    const theirs = completes(base);
    const diffs = new Map([...ours].map(([id, v]) => [id, v - theirs.get(id)!]));
    const [lo, hi] = bootstrap(diffs);
    paired.push(`| ${profile.name} | ${signed(complete - baseComplete)} | ${signed(lo)} to ${signed(hi)} | ${[...diffs.values()].filter((d) => d > 0).length} | ${[...diffs.values()].filter((d) => d < 0).length} |`);

    const inputs = dev.map((q) => readerInput(q, profile));
    const room = profile.contextWindow - profile.answerTokens;
    input.push(
      `| ${profile.name} | ${fmt(profile.contextWindow)} | ${fmt(mean(inputs.map((i) => i.first)))} | ${fmt(Math.max(...inputs.map((i) => i.first)))} | ${fmt(mean(inputs.map((i) => i.withSearch)))} | ${fmt(Math.max(...inputs.map((i) => i.withSearch)))} | ${inputs.filter((i) => i.withSearch <= room).length} of ${inputs.length} |`,
    );

    const types = [...new Set(runs.map((r) => r.q.type))].sort();
    byType.push(
      `### ${profile.name}`,
      "",
      "| Type | Questions | Evidence turns found | All evidence in packet | Mean packet tokens |",
      "| --- | --- | --- | --- | --- |",
      ...types.map((t) => {
        const r = runs.filter((x) => x.q.type === t);
        return `| ${t} | ${r.length} | ${pct(mean(r.map((x) => x.turnRecall)))} | ${pct(mean(r.map((x) => (x.complete ? 1 : 0))))} | ${fmt(mean(r.map((x) => x.tokens)))} |`;
      }),
      "",
    );

    // Fixed fills each budget; adaptive stops adding weak matches. Same ceilings, same segment cap.
    const points = { fixed: [] as Series["points"], adaptive: [] as Series["points"] };
    const rows: string[] = [];
    for (const budget of SWEEP) {
      const cells: string[] = [];
      for (const mode of ["fixed", "adaptive"] as const) {
        const p: Profile = { ...profile, packetTokens: budget, minConfidence: mode === "fixed" ? 0 : profile.minConfidence };
        const r = recallRuns(answerable, p);
        const c = mean(r.map((x) => (x.complete ? 1 : 0)));
        const t = mean(r.map((x) => x.tokens));
        points[mode].push({ x: t, y: c });
        cells.push(pct(c), fmt(t));
      }
      rows.push(`| ${fmt(budget)} | ${cells.join(" | ")} |`);
    }
    const key = rows.join("\n");
    const twin = seen.get(key);
    seen.set(key, twin ?? profile.name);
    if (twin) {
      for (const sr of series) if (sr.name.startsWith(`${twin} `)) sr.name = sr.name.replace(twin, "both profiles");
      sweeps.push(`### ${profile.name}`, "", `Same as ${twin}: the sweep only moves the ceiling, and both share segment cap ${fmt(profile.segmentTokens)} and cutoff ${profile.minConfidence}.`, "");
      continue;
    }
    const at8k = (mode: "fixed" | "adaptive") => points[mode].at(-1)!.y;
    const smallest = (mode: "fixed" | "adaptive") => SWEEP[points[mode].findIndex((p) => p.y >= at8k(mode) - 0.02)]!;
    sweeps.push(
      `### ${profile.name} (segment cap ${fmt(profile.segmentTokens)}, cutoff ${profile.minConfidence})`,
      "",
      "| Budget ceiling | Fixed: all evidence | Fixed: mean tokens | Adaptive: all evidence | Adaptive: mean tokens |",
      "| --- | --- | --- | --- | --- |",
      ...rows,
      "",
      `Smallest ceiling within 2 points of its own 8K score: fixed ${fmt(smallest("fixed"))}, adaptive ${fmt(smallest("adaptive"))}.`,
      "",
    );
    series.push({ name: `${profile.name} fixed`, points: points.fixed, dashed: true }, { name: `${profile.name} adaptive`, points: points.adaptive });
  }

  const report = [
    `# Packet recall: LongMemEval_S dev slice`,
    "",
    `${answerable.length} answerable questions of the ${dev.length}-question dev slice (${dev.length - answerable.length} abstention questions have no evidence to find). Full history averages ${fmt(fullTokens)} tokens per question. Builder: BM25 search, size-based segments, ${profiles.every((p) => embedderFor(p)) ? "and a static-embedder veto on the units the gate keeps (embedModel in each profile)" : "and no embedding veto (model files not fetched; run evals/scripts/fetch-embedders.sh)"}. No model calls. "All evidence in packet" means every labeled evidence turn is in it.`,
    "",
    `These are tuning numbers, not results: the segment cap and the cutoff were picked on this same slice, so they flatter the builder. With ${answerable.length} questions, one question moves "All evidence in packet" by ${pct(1 / answerable.length)}. Intervals are 95% bootstraps over questions. Two limits: an evidence chat with no labeled turn isn't counted, and recall leaves out what a reader would find by searching.`,
    "",
    "## Each profile at its own settings",
    "",
    "| Profile | Budget ceiling | Evidence chats found | Evidence turns found | All evidence in packet | 95% interval | Mean packet tokens | Largest packet |",
    "| --- | --- | --- | --- | --- | --- | --- | --- |",
    ...main,
    "",
    "Packet against plain BM25 top-k on the same questions:",
    "",
    "| Profile | All-evidence difference | 95% interval | Questions only the packet gets whole | Questions only BM25 gets whole |",
    "| --- | --- | --- | --- | --- |",
    ...paired,
    "",
    "Plain BM25 top-k is the baseline: the same units ranked by BM25 over all words and filled to the same ceiling, with nothing else. It also shows what ranking by the user's words adds, which suits LongMemEval, where 95% of the dev slice's evidence turns are user turns, and may not carry over to real chats.",
    "",
    "## What the reader takes in per question",
    "",
    "System prompt, tool definitions, packet and question; then the same plus one search result. Room for the answer is kept out of the window.",
    "",
    "| Profile | Context window | First call, mean | First call, largest | With one lookup, mean | With one lookup, largest | Fits with room to answer |",
    "| --- | --- | --- | --- | --- | --- | --- |",
    ...input,
    "",
    "## Recall against packet size",
    "",
    "![Recall against packet size](longmemeval-s-dev50-recall.svg)",
    "",
    ...sweeps,
    "## By question type",
    "",
    ...byType,
  ].join("\n");
  return { report, chart: recallChart(series) };
}

const completes = (runs: RecallRun[]) => new Map(runs.map((r) => [r.q.id, r.complete ? 1 : 0]));
const interval = (values: Map<string, number>) => bootstrap(values).map(pct).join(" to ");
const signed = (x: number) => `${x >= 0 ? "+" : ""}${(x * 100).toFixed(1)}`;
const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
const fmt = (x: number) => Math.round(x).toLocaleString("en-US");

if (import.meta.url === `file://${process.argv[1]}`) {
  process.exitCode = await main(process.argv.slice(2));
}
