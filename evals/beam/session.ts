// The Claude Code baselines for the BEAM head-to-head: Claude Code's own memory pieces, run through `claude -p` on a
// Claude plan. Per conversation, one Claude Code session takes in BEAM's sessions in order (one message per BEAM
// session, a short acknowledgement back), then each question runs on its own fork of that session, so questions can't
// leak into each other. See evals/README.md, "BEAM on a Claude plan", for how to run it.
//
// Arms, named for what they are:
//   cc-autocompact   Claude Code's default auto-compaction, auto-memory off, no tools
//   cc-automemory    auto memory on (file tools to write it, into a folder of this run's own), auto-compaction as default
//   cc-search        its own ingested session, with Beep's search_history over the conversation (search-mcp.ts) from the first chat
//
//   node --experimental-strip-types evals/beam/session.ts --split 100K --limit 1 --dry-run

import { randomUUID } from "node:crypto";
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { estimateTokens, PROFILES, type Session, type Usage } from "@beep/core";
import { BEAM_SEED, BEAM_SPLITS, beamOrder, beamQuestions, loadBeamFile, pickConversations } from "../src/beam.ts";
import { ClaudeCliFatal, ClaudeCliModel, claudeOnce, claudeVersion, QUIET_ENV, type ClaudeResult } from "../src/claude-cli.ts";
import { judge } from "../src/judge.ts";
import { CodexJudge, codexJudgeAnswers, codexLogin, DEFAULT_CODEX_MODEL, type Judgeable } from "../src/codex-judge.ts";
import { loadLongMemEval, type Question } from "../src/longmemeval.ts";
import { isOutage } from "../src/model.ts";
import { scoreOf, type Answer } from "../src/run.ts";
import type { ArmName } from "../src/arms.ts";

const ROOT = new URL("../..", import.meta.url).pathname;

export const CC_ARMS = ["cc-autocompact", "cc-automemory", "cc-search"] as const;
export type CcArm = (typeof CC_ARMS)[number];
type Ingest = "autocompact" | "automemory" | "search";
/**
 * Which ingested session an arm asks on. cc-search gets its own, with the search tool there from the first chat as for
 * someone who has it installed: added only at question time, it changed the tool list at the head of the prompt, so
 * every question missed the cache and rewrote the whole session (100K pilot: $47.68 of the run's ~$60, 0 searches).
 */
export const INGEST_OF: Record<CcArm, Ingest> = { "cc-autocompact": "autocompact", "cc-search": "search", "cc-automemory": "automemory" };

/** The one system prompt every arm gets, at ingest and at questions. */
export const SYSTEM = [
  "You are a helpful assistant in one long, ongoing conversation with the user.",
  "Each earlier chat with the user is pasted in as a transcript with its date. When a message asks you to acknowledge a transcript, reply with one short sentence.",
  "Otherwise, answer the user's message, drawing on what you know from your earlier chats with them.",
].join("\n");

export const ACK = "Got it.";

/** One BEAM session as the message that ingests it: the day's turns as a transcript, with the date. */
export const ingestMessage = (s: Session, i: number, of: number) =>
  `Our chat on ${s.date} (${i + 1} of ${of}):\n\n${s.turns.map((t) => `${t.role}: ${t.content}`).join("\n\n")}\n\n(End of that chat. Acknowledge it in one short sentence.)`;

/** The question as asked, with the day it's asked on, where Beep's reader gets it in the system prompt (arms.ts today). */
export const questionMessage = (q: Question) => `Today is ${q.date.replace(/ \d{1,2}:\d{2}$/, "")}.\n\n${q.question}`;

/** Where Claude Code keeps a session's transcript: <config dir>/projects/<cwd with every non-alphanumeric as ->/<id>.jsonl. */
export const configDir = () => process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude");
export const sessionFile = (cwd: string, id: string) => join(configDir(), "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"), `${id}.jsonl`);

/** A session's file wherever Claude Code put it (the folder name rule above is checked only on Linux; this doesn't rely on it). */
export function findSessionFile(id: string, cwd?: string): string | undefined {
  if (cwd && existsSync(sessionFile(cwd, id))) return sessionFile(cwd, id);
  const projects = join(configDir(), "projects");
  if (!existsSync(projects)) return undefined;
  return readdirSync(projects)
    .map((d) => join(projects, d, `${id}.jsonl`))
    .find(existsSync);
}

/**
 * What a session file shows: compactions (compact_boundary records, or compact summaries when there are none) and tool
 * calls. Shortcut: read off the JSONL as Claude Code 2.1.334 writes it; unverified on a session that really compacted.
 */
export function readSession(file: string | undefined): { compactions: number; toolUses: number; lines: number } {
  if (!file || !existsSync(file)) return { compactions: 0, toolUses: 0, lines: 0 };
  let boundaries = 0;
  let summaries = 0;
  let toolUses = 0;
  const lines = readFileSync(file, "utf8").split("\n").filter(Boolean);
  for (const line of lines) {
    let o: { type?: string; subtype?: string; isCompactSummary?: boolean; message?: { content?: unknown } };
    try {
      o = JSON.parse(line);
    } catch {
      continue;
    }
    if (o.type === "system" && o.subtype === "compact_boundary") boundaries++;
    if (o.isCompactSummary) summaries++;
    if (o.type === "assistant" && Array.isArray(o.message?.content)) toolUses += (o.message.content as { type?: string }[]).filter((b) => b.type === "tool_use").length;
  }
  return { compactions: Math.max(boundaries, summaries), toolUses, lines: lines.length };
}

/**
 * EXPERIMENTAL: writes a session file by hand, so the first BEAM sessions go in without paying a model call each.
 * Each exchange is a user record and an assistant record chained by parentUuid, the fields Claude Code 2.1.334 wrote
 * for a real -p turn. Check it with --check-prefill before trusting it: a format Claude Code doesn't read would leave
 * the history silently out.
 */
export function writePrefill(file: string, o: { cwd: string; sessionId: string; version: string; model: string }, exchanges: { user: string; assistant: string }[], start = Date.now() - exchanges.length * 2000) {
  mkdirSync(join(file, ".."), { recursive: true });
  const common = { isSidechain: false, userType: "external", entrypoint: "sdk-cli", cwd: o.cwd, sessionId: o.sessionId, version: o.version };
  let parent: string | null = null;
  const lines: string[] = [];
  exchanges.forEach((x, i) => {
    const user = randomUUID();
    const assistant = randomUUID();
    const at = (n: number) => new Date(start + i * 2000 + n).toISOString();
    lines.push(JSON.stringify({ parentUuid: parent, ...common, type: "user", message: { role: "user", content: x.user }, uuid: user, timestamp: at(0) }));
    lines.push(
      JSON.stringify({
        parentUuid: user,
        ...common,
        type: "assistant",
        message: { id: `msg_prefill_${i}`, type: "message", role: "assistant", model: o.model, content: [{ type: "text", text: x.assistant }], stop_reason: "end_turn", stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } },
        uuid: assistant,
        timestamp: at(1000),
      }),
    );
    parent = assistant;
  });
  writeFileSync(file, lines.join("\n") + "\n");
}

/** How many of the sessions go in by hand: as many as fit under `under` estimated tokens, counted as they'd be sent. */
export function prefillCount(sessions: Session[], under: number | undefined): number {
  if (!under) return 0;
  let total = estimateTokens(SYSTEM);
  let n = 0;
  for (const [i, s] of sessions.entries()) {
    total += estimateTokens(ingestMessage(s, i, sessions.length)) + estimateTokens(ACK);
    if (total >= under) break;
    n++;
  }
  return n;
}

/** Token totals a result reports; Claude Code 2.1.277+ restores a session's earlier totals on resume and fork. */
interface Totals {
  usage: ClaudeResult["usage"];
  cost: number;
  reportedCost: number;
}
const ZERO: Totals = { usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0 }, cost: 0, reportedCost: 0 };

/** One call's own share: the result less the session's totals before it, or the result as is when nothing was restored. */
export function stepOf(r: ClaudeResult, before: Totals, cumulative: boolean): Totals & { accounting: "delta" | "raw" } {
  const now: Totals = { usage: r.usage, cost: r.cost, reportedCost: r.reportedCost };
  if (!cumulative) return { ...now, accounting: "raw" };
  const usage = { ...ZERO.usage };
  for (const k of Object.keys(usage) as (keyof typeof usage)[]) usage[k] = now.usage[k] - before.usage[k];
  const d = { usage, cost: now.cost - before.cost, reportedCost: now.reportedCost - before.reportedCost };
  // A negative share means the totals weren't restored after all (an older Claude Code): the result is this call alone.
  if (Object.values(usage).some((v) => v < 0) || d.cost < -1e-9) return { ...now, accounting: "raw" };
  return { ...d, accounting: "delta" };
}

/** True from Claude Code 2.1.277, which carries a session's totals across resume and fork (agent-sdk/cost-tracking). */
export function restoresTotals(version: string | undefined): boolean {
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(version ?? "");
  if (!m) return true;
  const [a, b, c] = [Number(m[1]), Number(m[2]), Number(m[3])];
  return a > 2 || (a === 2 && (b > 1 || (b === 1 && c >= 277)));
}

export interface Options {
  split: string;
  data: string;
  conversations?: string[];
  limit?: number;
  arms: CcArm[];
  model: string;
  judgeModel?: string;
  /** --judge codex: no judge per answer; codex judges every arm's answer to a question in one call once all are in. */
  codexJudge?: { model?: string; each?: boolean; bin?: string };
  autocompact?: string;
  prefillUnder?: number;
  out: string;
  bin: string;
  dryRun?: boolean;
  log?: (line: string) => void;
}

interface State {
  cwd: string;
  sessionId: string;
  memDir?: string;
  /** BEAM sessions taken in so far, by hand or live. */
  next: number;
  prefilled: number;
  totals: Totals;
}

/** The argv every call of an ingest shares. */
export function baseArgs(o: Pick<Options, "model" | "autocompact">, ingest: Ingest, systemFile: string, memDir?: string): string[] {
  // Auto memory's instructions live in Claude Code's own prompt, so that arm keeps it and gets ours added at the end.
  const prompt = ingest === "automemory" ? "--append-system-prompt-file" : "--system-prompt-file";
  const args = ["-p", "--model", o.model, prompt, systemFile, "--strict-mcp-config", ...(o.autocompact ? ["--autocompact", o.autocompact] : [])];
  if (ingest !== "automemory") return [...args, "--tools", ""];
  // Auto memory writes files, so it gets the file tools, with edits allowed only in its own memory folder.
  return [...args, "--tools", "Read,Write,Edit", "--permission-mode", "acceptEdits", "--add-dir", memDir!, "--settings", JSON.stringify({ autoMemoryDirectory: memDir, claudeMdExcludes: ["**/CLAUDE.md", "**/CLAUDE.local.md", "**/AGENTS.md"] })];
}

/** Environment per ingest: no CLAUDE.md anywhere; auto memory off, or forced on for cc-automemory (env-vars docs). */
export const envOf = (ingest: Ingest): Record<string, string> => (ingest === "automemory" ? { CLAUDE_CODE_DISABLE_AUTO_MEMORY: "0" } : QUIET_ENV);
/**
 * Answers capped where Beep's reader is (the claude profile's answerTokens). Questions only: the variable covers "most
 * requests", and a compaction summary held to it could come out cut short.
 */
export const questionEnv = (ingest: Ingest) => ({ ...envOf(ingest), CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(PROFILES.claude.answerTokens) });

/** cc-search's extra flags at question time: the search server for this conversation, allowed without a prompt. */
export function searchArgs(data: string, conversationId: string): string[] {
  const server = { type: "stdio", command: process.execPath, args: ["--experimental-strip-types", "--no-warnings", join(ROOT, "evals/beam/search-mcp.ts"), resolve(data), conversationId] };
  return ["--mcp-config", JSON.stringify({ mcpServers: { beep: server } }), "--allowedTools", "mcp__beep__search_history"];
}

const quote = (a: string) => (/^[\w@%+=:,./-]+$/.test(a) ? a : `'${a.replaceAll("'", `'\\''`)}'`);

export async function runSessions(o: Options): Promise<number> {
  const log = o.log ?? ((l: string) => console.error(l));
  // A group is one history and the questions asked on it: a BEAM conversation, or one LongMemEval question (each has its own).
  let groups: { id: string; questions: Question[] }[];
  if (o.split === "longmemeval") {
    const ids = o.conversations && new Set(o.conversations);
    groups = loadLongMemEval(o.data).filter((q) => !ids || ids.has(q.id)).slice(0, o.limit).map((q) => ({ id: q.id, questions: [q] }));
    log(`LongMemEval: questions ${groups.map((g) => g.id).join(", ")}. Arms: ${o.arms.join(", ")}.`);
  } else {
    const all = loadBeamFile(o.data);
    groups = pickConversations(all, { conversations: o.conversations, limit: o.limit }).map((c) => ({ id: c.conversation_id, questions: beamQuestions(c) }));
    log(`BEAM-${o.split}: conversations ${groups.map((g) => g.id).join(", ")} (seeded order ${beamOrder(all.map((c) => c.conversation_id)).join(", ")}, seed ${BEAM_SEED}). Arms: ${o.arms.join(", ")}.`);
  }
  const ingests = [...new Set(o.arms.map((a) => INGEST_OF[a]))];

  if (o.dryRun) {
    for (const c of groups) {
      const questions = c.questions;
      const sessions = questions[0]!.sessions;
      const messages = sessions.map((s, i) => ingestMessage(s, i, sessions.length));
      const sizes = messages.map(estimateTokens);
      const transcript = sizes.reduce((a, b) => a + b, 0);
      const prefilled = prefillCount(sessions, o.prefillUnder);
      // Each live step re-reads the whole session so far (cached on the plan); summed, as if nothing compacted.
      const reread = sizes.reduce((acc, _, i) => acc + sizes.slice(0, i + 1).reduce((a, b) => a + b, 0), 0);
      const rubric = questions.reduce((a, q) => a + (q.rubric?.length ?? 0), 0);
      log(`\n${o.split === "longmemeval" ? "Question" : "Conversation"} ${c.id}: ${sessions.length} sessions, ~${transcript.toLocaleString("en-US")} tokens of transcript (core's estimateTokens), ~${reread.toLocaleString("en-US")} read across a live ingest if nothing compacts; ${questions.length} questions, ${rubric} rubric items to judge per arm.`);
      for (const ingest of ingests) {
        const args = [...baseArgs(o, ingest, "<run>/system-prompt.txt", "<run>/memory"), ...(ingest === "search" ? searchArgs(o.data, c.id) : [])];
        log(`  ingest ${ingest} (${o.arms.filter((a) => INGEST_OF[a] === ingest).join(", ")}), in an empty folder, env ${Object.entries(envOf(ingest)).map(([k, v]) => `${k}=${v}`).join(" ")}:`);
        if (prefilled) log(`    write ${prefilled} of ${sessions.length} sessions by hand into <session file> (experimental, ~${sizes.slice(0, prefilled).reduce((a, b) => a + b, 0).toLocaleString("en-US")} tokens)`);
        sessions.forEach((s, i) => {
          if (i < prefilled) return;
          const flags = i === 0 ? ["--session-id", "<uuid>"] : ["--resume", "<uuid>"];
          log(`    claude ${[...args, ...flags, "--output-format", "stream-json", "--verbose"].map(quote).join(" ")} < chat ${i + 1} of ${sessions.length} (${s.date}, ~${sizes[i]!.toLocaleString("en-US")} tokens)`);
        });
      }
      for (const arm of o.arms) {
        const args = [...baseArgs(o, INGEST_OF[arm], "<run>/system-prompt.txt", "<run>/memory"), "--resume", "<uuid>", "--fork-session", "--output-format", "stream-json", "--verbose", ...(arm === "cc-search" ? searchArgs(o.data, c.id) : [])];
        log(`  ${arm}, ${questions.length} times: claude ${args.map(quote).join(" ")} < question`);
      }
      if (o.codexJudge) {
        const j = new CodexJudge(o.codexJudge);
        log(`  judge: ${o.codexJudge.each ? `${questions.length} calls per arm` : `${questions.length} calls for all arms together`}, each: cd <empty temp folder> && codex ${j.args().map(quote).join(" ")} < <every rubric item and answer of one question>`);
      }
      if (o.judgeModel) log(`  judge: ${rubric} calls per arm, each: claude -p --output-format json --model ${o.judgeModel} --system-prompt-file <judge prompt> --tools '' --strict-mcp-config --no-session-persistence --effort low < rubric item`);
    }
    log("\nDry run: nothing was run or spent.");
    return 0;
  }

  const version = claudeVersion(o.bin);
  if (!version) {
    log("No `claude` on PATH. Install Claude Code, run `claude` once and log in with your Claude plan, then run this again.");
    return 1;
  }
  if (o.codexJudge) {
    try {
      log(`Codex judge ${o.codexJudge.model ?? DEFAULT_CODEX_MODEL}: ${codexLogin(o.codexJudge.bin)}`);
    } catch (e) {
      log(`${(e as Error).message} Nothing was run.`);
      return 1;
    }
  }
  const cumulative = restoresTotals(version);
  mkdirSync(o.out, { recursive: true });
  const systemFile = join(o.out, "system-prompt.txt");
  writeFileSync(systemFile, SYSTEM);
  writeFileSync(join(o.out, "run.json"), JSON.stringify({ claude: version, model: o.model, judge: o.codexJudge ? `codex ${o.codexJudge.model ?? DEFAULT_CODEX_MODEL}` : (o.judgeModel ?? null), split: o.split, conversations: groups.map((c) => c.id), arms: o.arms, autocompact: o.autocompact ?? "default", prefillUnder: o.prefillUnder ?? null, seed: BEAM_SEED }, null, 2));
  const answersFile = join(o.out, "answers.jsonl");
  const done = new Set(existsSync(answersFile) ? readFileSync(answersFile, "utf8").split("\n").filter(Boolean).map((l) => { const a = JSON.parse(l) as Answer; return `${a.arm}|${a.questionId}`; }) : []);
  const judgeClient = o.judgeModel ? new ClaudeCliModel({ bin: o.bin }) : undefined;

  try {
    for (const c of groups) {
      const questions = c.questions;
      const sessions = questions[0]!.sessions;
      for (const ingest of ingests) {
        const dir = join(o.out, c.id, ingest);
        mkdirSync(dir, { recursive: true });
        const stateFile = join(dir, "state.json");
        const state: State = existsSync(stateFile)
          ? JSON.parse(readFileSync(stateFile, "utf8"))
          : { cwd: realpathSync(mkdtempSync(join(tmpdir(), `beep-beam-${c.id}-`))), sessionId: randomUUID(), next: 0, prefilled: 0, totals: ZERO };
        if (ingest === "automemory") mkdirSync((state.memDir ??= join(dir, "memory")), { recursive: true });
        const save = () => writeFileSync(stateFile, JSON.stringify(state, null, 2));
        const base = [...baseArgs(o, ingest, systemFile, state.memDir), ...(ingest === "search" ? searchArgs(o.data, c.id) : [])];
        // Experimental: the first sessions written by hand, under the compaction threshold.
        // Not for auto memory: a chat written in by hand is one the model never got a turn to save notes from.
        if (state.next === 0 && o.prefillUnder && ingest !== "automemory") {
          const n = prefillCount(sessions, o.prefillUnder);
          if (n) {
            writePrefill(sessionFile(state.cwd, state.sessionId), { cwd: state.cwd, sessionId: state.sessionId, version: version.split(" ")[0]!, model: o.model }, sessions.slice(0, n).map((s, i) => ({ user: ingestMessage(s, i, sessions.length), assistant: ACK })));
            state.next = state.prefilled = n;
            appendFileSync(join(dir, "ingest.jsonl"), JSON.stringify({ conversation: c.id, ingest, steps: n, mode: "prefill", estTokens: sessions.slice(0, n).reduce((a, s, i) => a + estimateTokens(ingestMessage(s, i, sessions.length)), 0) }) + "\n");
            save();
          }
        }
        for (let i = state.next; i < sessions.length; i++) {
          const message = ingestMessage(sessions[i]!, i, sessions.length);
          const args = [...base, ...(i === 0 ? ["--session-id", state.sessionId] : ["--resume", state.sessionId]), "--output-format", "stream-json", "--verbose"];
          const started = Date.now();
          const r = await claudeOnce(args, { input: message, cwd: state.cwd, bin: o.bin, env: envOf(ingest) });
          const step = stepOf(r, state.totals, cumulative);
          const file = readSession(findSessionFile(state.sessionId, state.cwd));
          appendFileSync(
            join(dir, "ingest.jsonl"),
            JSON.stringify({ conversation: c.id, ingest, step: i, mode: "live", estTokens: estimateTokens(message), usage: step.usage, cost: step.cost, reportedCost: step.reportedCost, accounting: step.accounting, compactionsInStream: r.compactions, compactionsInFile: file.compactions, reply: r.text.slice(0, 200), latencyMs: Date.now() - started }) + "\n",
          );
          log(`  ${c.id} ${ingest}: chat ${i + 1}/${sessions.length} in, list price $${step.cost.toFixed(4)}, ${file.compactions} compaction(s) so far`);
          state.totals = { usage: r.usage, cost: r.cost, reportedCost: r.reportedCost };
          state.next = i + 1;
          save();
        }
        const after = readSession(findSessionFile(state.sessionId, state.cwd));
        const memoryFiles = state.memDir && existsSync(state.memDir) ? readdirSync(state.memDir, { recursive: true }).length : undefined;
        writeFileSync(join(dir, "ingested.json"), JSON.stringify({ sessionId: state.sessionId, cwd: state.cwd, compactions: after.compactions, memoryFiles, totals: state.totals }, null, 2));
        if (memoryFiles === 0) log(`  ${c.id} automemory: no memory files after ingest, so cc-automemory had nothing of its own to read.`);

        for (const arm of o.arms.filter((a) => INGEST_OF[a] === ingest)) {
          for (const q of questions) {
            if (done.has(`${arm}|${q.id}`)) continue;
            // Each fork gets its own copy of the memory folder, so what one question writes can't reach the next.
            let args = base;
            if (state.memDir) {
              const copy = join(dir, "questions", q.id, "memory");
              rmSync(copy, { recursive: true, force: true });
              cpSync(state.memDir, copy, { recursive: true });
              args = baseArgs(o, ingest, systemFile, copy);
            }
            const answer = await askOne(q, arm, { ...o, cumulative, judgeClient }, [...args, "--resume", state.sessionId, "--fork-session", "--output-format", "stream-json", "--verbose"], state, questionEnv(ingest), after);
            appendFileSync(answersFile, JSON.stringify(answer) + "\n");
            log(`  ${c.id} ${arm} ${q.type}: ${answer.error ? `error: ${answer.error.slice(0, 120)}` : `score ${scoreOf(answer)}`}`);
          }
        }
      }
    }
  } catch (e) {
    if (e instanceof ClaudeCliFatal || isOutage(e)) {
      log(`${(e as Error).message}\nStopped. Everything finished so far is kept in ${o.out}; the same command picks up where this stopped.`);
      return 1;
    }
    throw e;
  }
  writeSessionSummary(o.out, o.arms);
  if (o.codexJudge) {
    const answers = readFileSync(answersFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Judgeable);
    try {
      await codexJudgeAnswers(answers, new Map(groups.flatMap((g) => g.questions).map((q) => [q.id, q])), { ...o.codexJudge, out: o.out, log });
    } catch (e) {
      log(`${(e as Error).message}\nThe answers are kept; the same command judges what's left without asking anything again.`);
      return 1;
    }
  }
  log(`Answers and summary in ${o.out}`);
  return 0;
}

async function askOne(q: Question, arm: CcArm, o: Options & { cumulative: boolean; judgeClient?: ClaudeCliModel }, args: string[], state: State, env: Record<string, string>, ingested: { compactions: number; toolUses: number }): Promise<Answer & Record<string, unknown>> {
  const base = { questionId: q.id, type: q.abstention ? "abstention" : q.type, arm: arm as ArmName, repeat: 0, contextTokens: 0, queries: [] };
  const started = Date.now();
  let r: ClaudeResult;
  try {
    r = await claudeOnce(args, { input: questionMessage(q), cwd: state.cwd, bin: o.bin, env });
  } catch (e) {
    // The plan's login or limits stop the run; a plain failure is a wrong answer, as in the harness.
    if (e instanceof ClaudeCliFatal || isOutage(e)) throw e;
    return { ...base, answer: "", calls: [], toolCalls: 0, pass: false, judgeReply: "", error: String(e) };
  }
  const step = stepOf(r, state.totals, o.cumulative);
  const fork = readSession(findSessionFile(r.sessionId, state.cwd));
  const calls: Answer["calls"] = [{ purpose: "reader", model: o.model, ...step.usage, cost: step.cost, reportedCost: step.reportedCost, latencyMs: Date.now() - started }];
  const extra = { sessionId: r.sessionId, accounting: step.accounting, compactions: Math.max(0, fork.compactions - ingested.compactions) };
  // The stream counts this question's calls itself; the session file is a fallback, and on 500K it wasn't found (0 calls
  // logged while conversation 3's questions read twice their session, a search and an answer).
  const result = { ...base, ...extra, answer: r.text, calls, toolCalls: Math.max(r.toolUses, fork.toolUses - ingested.toolUses) };
  if (!r.text) return { ...result, pass: false, judgeReply: "", error: "Empty answer: the reader returned no text." };
  if (!o.judgeClient || !o.judgeModel) return { ...result, pass: false, judgeReply: "(not judged)" };
  try {
    const v = await judge(o.judgeClient, o.judgeModel, q, r.text);
    calls.push({ purpose: "judge", model: o.judgeModel, ...v.usage, cost: v.cost ?? 0, ...(v.reportedCost !== undefined ? { reportedCost: v.reportedCost } : {}), latencyMs: v.latencyMs });
    return { ...result, pass: v.pass, ...(v.score !== undefined ? { score: v.score } : {}), judgeReply: v.reply };
  } catch (e) {
    if (e instanceof ClaudeCliFatal) throw e;
    return { ...result, pass: false, judgeReply: "", error: String(e), ...(isOutage(e) ? { outage: true } : {}) };
  }
}

/**
 * Compactions seen as the context shrinking: a chat whose prompt is under 60% of the one before (a session only grows
 * otherwise). Claude Code 2.1.335 left no compact_boundary in its stream or session file on 500K, where every
 * autocompact ingest fell from 416–479K to 127–211K. Each ingest step's usage sums its calls, so an auto-memory chat
 * with fewer file writes can look smaller; 60% keeps those out.
 */
export function contextDrops(steps: Partial<Usage>[]): number {
  const prompt = steps.map((u) => (u.input ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0) + (u.cacheWrite1h ?? 0));
  return prompt.filter((p, i) => i > 0 && p < 0.6 * prompt[i - 1]!).length;
}

/** Per arm: mean score, what the questions and the ingest cost at list prices, compactions, and cost per correct answer. */
export function writeSessionSummary(out: string, arms: CcArm[]) {
  const answers = readFileSync(join(out, "answers.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Answer & { compactions?: number });
  const ingests = new Map<string, { cost: number; reported: number; compactions: number }>();
  for (const conv of readdirSync(out, { withFileTypes: true }).filter((d) => d.isDirectory())) {
    for (const ingest of ["autocompact", "automemory", "search"]) {
      const f = join(out, conv.name, ingest, "ingest.jsonl");
      if (!existsSync(f)) continue;
      const steps = readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as { cost?: number; reportedCost?: number; compactionsInFile?: number; usage?: Partial<Usage> });
      const prev = ingests.get(ingest) ?? { cost: 0, reported: 0, compactions: 0 };
      const counted = Math.max(0, ...steps.map((s) => s.compactionsInFile ?? 0), contextDrops(steps.map((s) => s.usage ?? {})));
      ingests.set(ingest, { cost: prev.cost + steps.reduce((a, s) => a + (s.cost ?? 0), 0), reported: prev.reported + steps.reduce((a, s) => a + (s.reportedCost ?? 0), 0), compactions: prev.compactions + counted });
    }
  }
  const rows = arms.map((arm) => {
    const mine = answers.filter((a) => a.arm === (arm as string) && !a.outage);
    const score = mine.reduce((a, x) => a + scoreOf(x), 0);
    const reader = mine.reduce((a, x) => a + x.calls.filter((c) => c.purpose === "reader").reduce((s, c) => s + c.cost, 0), 0);
    const judged = mine.reduce((a, x) => a + x.calls.filter((c) => c.purpose === "judge").reduce((s, c) => s + c.cost, 0), 0);
    const ing = ingests.get(INGEST_OF[arm]) ?? { cost: 0, reported: 0, compactions: 0 };
    const total = ing.cost + reader;
    return `| ${arm} | ${mine.length} | ${((score / (mine.length || 1)) * 100).toFixed(1)}% | ${mine.filter((a) => a.error).length} | $${ing.cost.toFixed(2)} | $${reader.toFixed(2)} | $${total.toFixed(2)} | ${score ? `$${(total / score).toFixed(3)}` : "n/a"} | ${ing.compactions} | $${judged.toFixed(2)} |`;
  });
  const md = [
    "# BEAM, Claude Code arms",
    "",
    "Scores are BEAM's rubric (each item 1, 0.5 or 0, averaged per question). Costs are list prices for the tokens Claude Code reported, cache reads and writes included; nothing here was billed per token. Each arm's ingest is its own (cc-search's has the search tool from the start). Cost per correct answer is ingest plus questions over the summed score.",
    "",
    "| Arm | Questions | Mean score | Errors | Ingest cost | Question cost | Total | Per correct answer | Compactions in ingest (max per conversation, summed) | Judge cost |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    ...rows,
    "",
  ].join("\n");
  writeFileSync(join(out, "summary.md"), md);
  return md;
}

/**
 * --check-prefill: one real call that shows whether a hand-written session file is read. Writes a two-exchange session
 * with a planted fact, resumes it and asks for the fact.
 */
export async function checkPrefill(o: { model: string; bin: string; log?: (l: string) => void }): Promise<number> {
  const log = o.log ?? ((l: string) => console.error(l));
  const version = claudeVersion(o.bin);
  if (!version) {
    log("No `claude` on PATH.");
    return 1;
  }
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "beep-prefill-check-")));
  const id = randomUUID();
  const file = sessionFile(cwd, id);
  const s1: Session = { id: "chat-1", date: "2024/01/02 (Tue) 00:00", turns: [{ role: "user", content: "My gym locker code is 4417, don't let me forget it." }, { role: "assistant", content: "Noted: 4417." }] };
  const s2: Session = { id: "chat-2", date: "2024/01/09 (Tue) 00:00", turns: [{ role: "user", content: "What should I cook tonight?" }, { role: "assistant", content: "Try a lentil soup." }] };
  writePrefill(file, { cwd, sessionId: id, version: version.split(" ")[0]!, model: o.model }, [s1, s2].map((s, i) => ({ user: ingestMessage(s, i, 2), assistant: ACK })));
  const systemFile = join(cwd, "..", `${id}-system.txt`);
  writeFileSync(systemFile, SYSTEM);
  log(`Wrote ${file}. Asking about it once on ${o.model} (one call on your plan)...`);
  const r = await claudeOnce(["-p", "--model", o.model, "--system-prompt-file", systemFile, "--strict-mcp-config", "--tools", "", "--resume", id, "--output-format", "json"], { input: "What's my gym locker code? Reply with the number only.", cwd, bin: o.bin, env: QUIET_ENV });
  const ok = r.text.includes("4417");
  log(`Answer: ${JSON.stringify(r.text)}. Input tokens: ${r.usage.input + r.usage.cacheRead + r.usage.cacheWrite + r.usage.cacheWrite1h}.`);
  log(ok ? "The hand-written session was read: --prefill-under is safe to use with this Claude Code version." : "The answer doesn't have the planted code: Claude Code didn't read the hand-written session. Don't use --prefill-under with this version.");
  return ok ? 0 : 1;
}

const usage = `Usage: node --experimental-strip-types evals/beam/session.ts [options]

Runs the Claude Code arms of the BEAM head-to-head through \`claude -p\` on a Claude plan.

  --split <name>          100K (default), 500K or 1M, or longmemeval (needs --data: a LongMemEval file, _S or a cut of
                          _M; each question gets its own ingest; --conversations takes question ids; no cc-search)
  --data <file>           Default evals/data/beam/<split>.jsonl (python3 evals/scripts/prep-beam.py)
  --conversations <ids>   These conversation ids, comma-separated
  --limit <n>             The first n conversations in the order seeded with ${BEAM_SEED}
  --arms <list>           Default ${CC_ARMS.join(",")}
  --model <id>            The model for every arm (default claude-opus-5-5)
  --judge <id>            The judge, through claude -p (default claude-opus-5-5); --judge none keeps answers unjudged;
                          --judge codex judges with GPT through the Codex CLI on a ChatGPT plan (summary-codex.md)
  --judge-model <m>       With --judge codex: the model (default ${DEFAULT_CODEX_MODEL})
  --judge-each            With --judge codex: one call per answer, not every arm's answer to a question in one call
  --autocompact <v>       Passed to claude --autocompact (auto, or a window of 100k or more); default: Claude Code's own
  --prefill-under <n>     EXPERIMENTAL: write the first sessions into the session file by hand, up to n estimated
                          tokens (keep it under the compaction threshold, ~367K on auto), then feed the rest live.
                          Run --check-prefill first.
  --check-prefill         One real call: is a hand-written session read? Run before trusting --prefill-under
  --claude <bin>          The Claude Code binary to run (default claude), like a build logged in to another account
  --dry-run               Print every command and a token estimate per conversation; runs nothing, spends nothing
  --out <dir>             Default evals/runs/beam-cc-<split>-<time>; rerun with the same --out to pick up where it stopped`;

export async function main(argv: string[]): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    options: {
      split: { type: "string", default: "100K" },
      data: { type: "string" },
      conversations: { type: "string" },
      limit: { type: "string" },
      arms: { type: "string", default: CC_ARMS.join(",") },
      model: { type: "string", default: "claude-opus-5-5" },
      judge: { type: "string", default: "claude-opus-5-5" },
      "judge-model": { type: "string", default: DEFAULT_CODEX_MODEL },
      "judge-each": { type: "boolean", default: false },
      autocompact: { type: "string" },
      "prefill-under": { type: "string" },
      "check-prefill": { type: "boolean", default: false },
      "dry-run": { type: "boolean", default: false },
      out: { type: "string" },
      claude: { type: "string", default: "claude" },
      help: { type: "boolean", default: false },
    },
  });
  if (values.help) {
    console.log(usage);
    return 0;
  }
  if (values["check-prefill"]) return checkPrefill({ model: values.model, bin: values.claude });
  const lme = values.split === "longmemeval";
  if (!lme && !(BEAM_SPLITS as readonly string[]).includes(values.split)) {
    console.error(`Unknown split ${values.split}: use ${BEAM_SPLITS.join(", ")} or longmemeval.`);
    return 1;
  }
  const arms = values.arms.split(",").map((a) => a.trim()) as CcArm[];
  const unknown = arms.filter((a) => !CC_ARMS.includes(a));
  if (unknown.length) {
    console.error(`Unknown arm ${unknown.join(", ")}: use ${CC_ARMS.join(", ")}.`);
    return 1;
  }
  // shortcut: cc-search's server reads BEAM's file; on LongMemEval it would need search-mcp.ts taught that format.
  if (lme && (arms.includes("cc-search") || !values.data)) {
    console.error("--split longmemeval needs --data, and runs cc-autocompact and cc-automemory only.");
    return 1;
  }
  const limit = values.limit ? Number(values.limit) : undefined;
  const prefillUnder = values["prefill-under"] ? Number(values["prefill-under"]) : undefined;
  if ((limit !== undefined && (!Number.isInteger(limit) || limit < 1)) || (prefillUnder !== undefined && !(prefillUnder > 0))) {
    console.error("--limit and --prefill-under take a positive whole number.");
    return 1;
  }
  // Absolute, since claude and the search server run from a temp folder.
  const data = resolve(values.data ?? join(ROOT, "evals/data/beam", `${values.split}.jsonl`));
  if (!existsSync(data)) {
    if (lme) return (console.error(`No file at ${data}.`), 1);
    console.error(`No BEAM data at ${data}. Run python3 evals/scripts/prep-beam.py ${values.split} first.`);
    return 1;
  }
  try {
    return await runSessions({
      split: values.split,
      data,
      conversations: values.conversations?.split(",").map((s) => s.trim()).filter(Boolean),
      limit,
      arms,
      model: values.model,
      judgeModel: values.judge === "none" || values.judge === "codex" ? undefined : values.judge,
      codexJudge: values.judge === "codex" ? { model: values["judge-model"], each: values["judge-each"] } : undefined,
      autocompact: values.autocompact,
      prefillUnder,
      out: resolve(values.out ?? join(ROOT, "evals/runs", `beam-cc-${values.split}-${new Date().toISOString().replace(/[:.]/g, "-")}`)),
      bin: values.claude,
      dryRun: values["dry-run"],
    });
  } catch (e) {
    console.error((e as Error).message);
    return 1;
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  process.exitCode = await main(process.argv.slice(2));
}
