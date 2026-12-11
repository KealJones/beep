// doc2query for Beep: a model writes the questions each user turn answers ("do I have a pet?" for "took Biscuit to the
// vet"), and they're added to the turn's text, so both BM25 and Potion can match a message that names a category the
// turn never says. LongMemEval's authors found value + extracted facts beat the plain value (recall@5 0.582 -> 0.644 on
// LongMemEval_M); "Naive RAG Is Stronger Than We Thought" (arXiv 2610.30755) found fact and summary augmentation hurt
// on MemoryAgentBench. This checks it on Beep's own packet. Not in the app: there, the look-back pass would write them.
//
// Step 1, generate (runs on your Claude plan through Claude Code, cached and resumable):
//   node --experimental-strip-types --no-warnings evals/loop/doc2query.ts gen --split dev --bin clause [--model haiku] [--batch 40] [--jobs 4]
// Step 2, score (free): the real builder on plain vs expanded histories, all-evidence recall and, on dev, false
// inclusions on the should-be-empty tiers.
//   node --max-old-space-size=12288 --experimental-strip-types --no-warnings evals/loop/doc2query.ts eval --split dev

import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { buildPacket, PROFILES, type Profile, type Session } from "@beep/core";
import { claudeOnce, QUIET_ENV } from "../src/claude-cli.ts";
import { headlineHeldOut } from "../src/cli.ts";
import { embedderFor } from "../src/embedder.ts";
import { loadLongMemEval, type Question } from "../src/longmemeval.ts";
import { packetRecall } from "../src/recall.ts";
import { buildProbes, DATA, devQuestions, loadTier1, runProbe, summarize, TIER1_TIME } from "./empty-rate.ts";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    split: { type: "string", default: "dev" },
    bin: { type: "string", default: "claude" },
    model: { type: "string", default: "haiku" },
    batch: { type: "string", default: "40" },
    jobs: { type: "string", default: "4" },
  },
});
const CACHE = join(import.meta.dirname, `../data/doc2query/${values.model}.jsonl`);
const hash = (text: string) => createHash("sha1").update(text).digest("hex");

export const PROMPT = `Below are numbered messages a person sent to an AI assistant. For each one, write up to 3 short questions the person might ask much later that this message answers, about themselves or their life: what they own, who's in their family, their pets, job, plans, dates, places, preferences and so on. Use the everyday words someone would ask with, which are often broader than the message's own words (a message about a corgi answers "do I have a pet?"). A message that says nothing about the person (a coding task, a general question) gets an empty list.

Reply with only a JSON object mapping each number to its list, like {"1": ["do I have a pet?"], "2": []}.`;

/** Turns' extra text: the questions, after the turn's own words (the LongMemEval paper's "value + facts" layout). */
export const expand = (content: string, qs: string[] | undefined) => (qs?.length ? `${content}\n(Answers: ${qs.join(" / ")})` : content);

function load(): Map<string, string[]> {
  const out = new Map<string, string[]>();
  if (!existsSync(CACHE)) return out;
  for (const line of readFileSync(CACHE, "utf8").split("\n")) if (line.trim()) {
    const { h, q } = JSON.parse(line) as { h: string; q: string[] };
    out.set(h, q);
  }
  return out;
}

const all = loadLongMemEval(DATA);
const dev = devQuestions(all);
const split = values.split === "held-out" ? headlineHeldOut(all, dev).questions : dev;

if (positionals[0] === "gen") {
  const done = load();
  const todo = [...new Set(split.flatMap((q) => q.sessions.flatMap((s) => s.turns.filter((t) => t.role === "user").map((t) => t.content))))].filter((t) => !done.has(hash(t)));
  const size = Number(values.batch);
  const batches = Array.from({ length: Math.ceil(todo.length / size) }, (_, i) => todo.slice(i * size, (i + 1) * size));
  console.error(`${done.size} cached, ${todo.length} turns to go in ${batches.length} calls on ${values.model}`);
  mkdirSync(dirname(CACHE), { recursive: true });
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "beep-doc2query-")));
  let cost = 0, finished = 0, failed = 0;
  const worker = async () => {
    for (let b = batches.shift(); b; b = batches.shift()) {
      const input = `${PROMPT}\n\n${b.map((t, i) => `${i + 1}. ${t.replace(/\s+/g, " ").slice(0, 2000)}`).join("\n\n")}`;
      try {
        const r = await claudeOnce(["-p", "--output-format", "json", "--model", values.model!, "--system-prompt", "You write short search questions as JSON.", "--tools", "", "--strict-mcp-config", "--no-session-persistence"], { input, cwd, bin: values.bin, env: QUIET_ENV });
        cost += r.cost;
        const json = JSON.parse(r.text.slice(r.text.indexOf("{"), r.text.lastIndexOf("}") + 1)) as Record<string, unknown>;
        const lines = b.map((t, i) => {
          const q = json[String(i + 1)];
          return JSON.stringify({ h: hash(t), q: Array.isArray(q) ? q.filter((x) => typeof x === "string").slice(0, 3) : [] });
        });
        appendFileSync(CACHE, lines.join("\n") + "\n");
      } catch (e) {
        // A bad batch is retried on the next run, since nothing of it was cached.
        failed++;
        console.error(`batch failed: ${(e as Error).message.slice(0, 200)}`);
        if ((e as Error).name === "ClaudeCliFatal") throw e;
      }
      if (++finished % 10 === 0) console.error(`${finished} calls done, $${cost.toFixed(2)} at list prices`);
    }
  };
  await Promise.all(Array.from({ length: Number(values.jobs) }, worker));
  console.error(`done: ${finished} calls, ${failed} failed (rerun to retry them), $${cost.toFixed(2)} at list prices`);
} else if (positionals[0] === "eval") {
  const cache = load();
  const expandAll = (sessions: Session[]): Session[] =>
    sessions.map((s) => ({ ...s, turns: s.turns.map((t) => (t.role === "user" ? { ...t, content: expand(t.content, cache.get(hash(t.content))) } : t)) }));
  const users = split.flatMap((q) => q.sessions.flatMap((s) => s.turns.filter((t) => t.role === "user")));
  const covered = users.filter((t) => cache.has(hash(t.content))).length / users.length;
  if (covered < 0.99) console.error(`warning: only ${(100 * covered).toFixed(1)}% of ${values.split}'s user turns have questions; run gen first`);
  const questions = split.filter((q) => q.evidence.turns.length);
  const probes = values.split === "dev" ? buildProbes(dev, loadTier1(), { timePrompts: loadTier1(TIER1_TIME) }).filter((p) => /^tier[123]/.test(p.tier)) : [];
  console.log(`# doc2query (${values.model}), ${values.split}: ${questions.length} answerable questions, ${(100 * covered).toFixed(1)}% of user turns expanded${probes.length ? `, ${probes.length} should-be-empty prompts` : ""}\n`);
  console.log("| Profile | History | All evidence | Gained | Lost | Mean tokens | Tier 1 FI | Tier 1t FI | Tier 2 FI | Tier 3 FI |");
  console.log("| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |");
  for (const profile of [PROFILES.claude, PROFILES.smallLocal] as Profile[]) {
    const embed = embedderFor(profile);
    let before: boolean[] = [];
    for (const expanded of [false, true]) {
      const h = (s: Session[]) => (expanded ? expandAll(s) : s);
      const rows = questions.map((q: Question) => {
        const p = buildPacket({ history: h(q.sessions), message: q.question, profile, currentSessionId: q.current, embed });
        return { ok: packetRecall(q, p, profile.segmentTokens).complete, tokens: p.tokens };
      });
      if (!expanded) before = rows.map((r) => r.ok);
      const tiers = probes.length ? summarize(probes.map((p) => runProbe({ ...p, history: h(p.history) }, profile))) : [];
      const fi = (t: string) => tiers.find((r) => r.tier === t)?.falseInclusions.toFixed(2) ?? "–";
      const ok = rows.filter((r) => r.ok).length;
      console.log(`| ${profile.name} | ${expanded ? "expanded" : "plain (shipped)"} | ${((100 * ok) / rows.length).toFixed(1)}% | ${rows.filter((r, i) => r.ok && !before[i]).length} | ${rows.filter((r, i) => !r.ok && before[i]).length} | ${Math.round(rows.reduce((a, r) => a + r.tokens, 0) / rows.length)} | ${fi("tier1-off-history")} | ${fi("tier1t-time-phrases")} | ${fi("tier2-cross-history")} | ${fi("tier3-evidence-ablated")} |`);
    }
  }
} else {
  console.error("Usage: doc2query.ts gen|eval --split dev|held-out [--bin clause] [--model haiku] [--batch 40] [--jobs 4]");
  process.exitCode = 1;
}
