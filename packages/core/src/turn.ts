// A turn's model loop, one code path for the web chat, the CLI and the eval reader: call the model, run its tools,
// and go back until it answers. A turn never stops for room. When the next round won't fit the profile's window, it
// carries on in a fresh context that holds the message, a note of what was done so far and the round it was on.
// Ported from Squiggle (github.com/KealJones/squiggle): carryOn, checkpoint, plan and step mode (docs/harness.md).

import { LAST_ROUND_NOTE, replyTokens, withNote } from "./prompt.ts";
import type { Profile } from "./profiles.ts";
import { ContextFullError, type ModelReply, type ReplyBlock } from "./providers.ts";
import { estimateTokens } from "./text.ts";
import { splitTopics } from "./topics.ts";

/** Fresh contexts a turn may start for room (its own or the model's checkpoints) before it asks whether to go on. */

/** Calls cut off at the reply limit that a context tells the model about before it gives up on them. */
const MAX_CUT_CALLS = 3;
/** The same call may run this many rounds in a row; past that it's refused. LFM3 once ran one grep 270 times. */
const SAME_CALL_RUNS = 3;
/** Refused repeats before the context has to answer. */
const MAX_REPEATS = 3;
const REPEAT = (n: number) =>
  `You've run this exact call ${n} times in a row, and its result is above. It won't change: use that result, try something different, or answer.`;
const CUT_CALL = (tokens: number) =>
  `This call was cut off: your reply ran past its ${tokens.toLocaleString("en-US")}-token limit while writing it, so it didn't run. Do it in smaller pieces: one file per call, or a long file in parts (write the first part, then append the rest).`;

export const MAX_CHAINS = 4;
const MAX_STEPS = 8;
const MAX_REVISIONS = 3;
/** Characters of one call's gist, and of the call itself. */
const GIST_CHARS = 100;
const CALL_CHARS = 120;

type Block = ReplyBlock & { tool_use_id?: string; content?: unknown; is_error?: boolean };
export interface Msg {
  role: "user" | "assistant";
  content: string | Block[];
}
export interface ToolDef {
  name: string;
  [k: string]: unknown;
}
/** One request, as a provider takes it. */
export interface LoopRequest {
  system: string;
  messages: Msg[];
  tools?: ToolDef[];
  toolChoice?: "none";
  maxTokens: number;
}
export interface ToolOutcome {
  output: string;
  isError?: boolean;
}
/** One call of a turn: what ran, and a short gist of what came back. Saved with the turn; the next turn sees it. */
export interface CallGist {
  call: string;
  gist: string;
}
export interface TaskStep {
  text: string;
  status: "todo" | "done" | "asked";
  result?: string;
}
/** A plan (plan and done). Saved with the turn while it waits on the user or was paused, so the next message picks it up. */
export interface Task {
  goal: string;
  /** The message that started it. */
  request: string;
  steps: TaskStep[];
  status: "active" | "waiting" | "stopped" | "done";
  /** What a step asked the user, while waiting. */
  question?: string;
  answers?: { q: string; a: string }[];
  revisions?: number;
}

const obj = (properties: Record<string, unknown>, required: string[]) => ({ type: "object" as const, properties, required });
const str = (description: string) => ({ type: "string", description });

export const CHECKPOINT_TOOL = {
  name: "checkpoint",
  description:
    "Your window is filling up: save where you are and carry on in a fresh context. The fresh one gets the user's message, your summary and next. The user sees one reply.",
  input_schema: obj({ summary: str("What you know and have done so far: facts, paths, numbers, unfinished thinking"), next: str("What to do next") }, ["summary", "next"]),
};
export const PLAN_TOOL = {
  name: "plan",
  description:
    "Plan a request that takes several steps. Each step then runs in its own fresh context with the goal, the plan and earlier steps' results, and ends with done. Calling it again revises the plan; finished steps keep their results.",
  input_schema: obj({ goal: str("What the user wants, in one line"), steps: { type: "array", items: { type: "string" }, description: "Short imperative steps, in order" } }, ["goal", "steps"]),
};
export const DONE_TOOL = {
  name: "done",
  description: "Finish the current step with what later steps need (paths, numbers, names, decisions), in one to three lines. Keep the fact, not the page.",
  input_schema: obj({ result: str("What this step found or did") }, ["result"]),
};
/** The previous reply's calls, as gists. messagePrompt runs it for the model when that reply used tools. */
export const RECENT_CALLS_TOOL = {
  name: "recent_calls",
  description: "The tool calls from your last reply in this chat, each with a short gist of what it returned.",
  input_schema: obj({}, []),
};
export const RECENT_CALLS_ID = "toolu_beep_prefetch_calls";
const HARNESS = [CHECKPOINT_TOOL, PLAN_TOOL, DONE_TOOL, RECENT_CALLS_TOOL];

// ── Gists ────────────────────────────────────────────────────────────────

const oneLine = (s: string, max: number) => {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};

/** A call as one line: `$ git show …` for bash, `name(“query”)` for the rest. */
export function callText(name: string, input: Record<string, unknown> = {}): string {
  if (name === "bash") return `$ ${oneLine(String(input.command ?? ""), CALL_CHARS)}`;
  const args = Object.values(input).map((v) => (typeof v === "string" ? `“${oneLine(v, 80)}”` : oneLine(JSON.stringify(v), 80)));
  return `${name}(${args.join(", ")})`;
}

/** What a call returned, in a line, with no model call: its first meaningful lines, the exit code, the size, where it was saved. */
export function gistOf(output: string, o: { isError?: boolean; saved?: string } = {}): string {
  const lines = output.replace(/\n$/, "").split("\n"); // a trailing newline isn't a line: "ls" output read as one line too many
  const exit = /(?:^|\n)exit code (\d+)\s*$/.exec(output)?.[1];
  const meaningful = lines.map((l) => l.replace(/\s+/g, " ").trim()).filter((l) => /[\p{L}\p{N}]/u.test(l) && !/^(?:exit code \d+|stderr:)$/.test(l));
  const head = oneLine(meaningful.slice(0, 2).join(" | "), GIST_CHARS);
  const parts = [o.isError ? `error: ${head || "(no message)"}` : head || "(no output)"];
  if (exit) parts.push(`exit ${exit}`);
  if (lines.length > 3 || output.length > 300) parts.push(`${lines.length.toLocaleString("en-US")} lines, ~${estimateTokens(output).toLocaleString("en-US")} tokens`);
  if (o.saved) parts.push(`saved at ${o.saved}`);
  return parts.join(" · ");
}

/** A call log as lines, newest kept when it runs over `maxTokens`. */
export function renderCalls(log: CallGist[], maxTokens = Infinity): string {
  const lines: string[] = [];
  let left = maxTokens;
  for (let i = log.length - 1; i >= 0; i--) {
    const line = `- ${log[i]!.call} → ${log[i]!.gist}`;
    if (estimateTokens(line) > left) {
      lines.unshift(`(${i + 1} earlier ${i ? "calls" : "call"} left out)`);
      break;
    }
    lines.unshift(line);
    left -= estimateTokens(line);
  }
  return lines.join("\n");
}

/** The recent_calls tool's text for the previous reply's log. */
export const recentCallsText = (log: CallGist[], profile: Profile) =>
  `Your last reply's tool calls, oldest first, each with a gist of what it returned. They already ran; run one again only for something new.\n${renderCalls(log, Math.min(1500, profile.contextWindow * 0.15))}`;

// ── Small windows ────────────────────────────────────────────────────────

/** The model manages its own window: a small, finite one on a profile that says so. */
const managed = (p: Profile) => Boolean(p.managed) && Number.isFinite(p.contextWindow);
const lowRoom = (p: Profile) => Math.round(p.contextWindow * 0.15);

/** Told up front, on small windows (Squiggle's "told up front"). `files`: big outputs are saved where the shell can read them. */
export function upfrontNote(p: Profile, files: boolean): string {
  return [
    `Your context window is small: ${p.contextWindow.toLocaleString("en-US")} tokens for everything, your reply included. Don't try to fit everything into one reply.`,
    files ? "Read big files and outputs in pieces (grep -n, head, sed -n '40,80p', tail); an output too big for the window is saved to a file and you get its start and end." : "",
    "A request with several parts: call plan, and each step gets a fresh context. Running low on room: call checkpoint and carry on fresh.",
  ].filter(Boolean).join(" ");
}

/** The budget line (Squiggle's "a budget line on every prompt"), with the low-room note when little is left. */
export function budgetLine(used: number, p: Profile): string {
  const left = p.contextWindow - used - p.answerTokens;
  const r = (n: number) => Math.max(0, Math.round(n / 10) * 10).toLocaleString("en-US");
  const line = `Context: ${r(used)} of ${p.contextWindow.toLocaleString("en-US")} tokens used (about ${r(left)} left after room for your reply).`;
  return left < lowRoom(p) ? `${line} You're running low on room: finish now, or call checkpoint with what you need for the next part.` : line;
}

/**
 * A tool result small enough for the window: one bigger than the profile's share of it is saved whole (`save`, when
 * the front end has somewhere to keep it) and the model gets its start and end, the path and how to read the rest.
 */
export async function fitOutput(output: string, p: Profile, save?: (text: string) => Promise<string>): Promise<{ text: string; saved?: string }> {
  if (!managed(p)) return { text: output };
  const limit = Math.floor(p.contextWindow * (p.outputShare ?? 0.25));
  const tokens = estimateTokens(output);
  if (tokens <= limit) return { text: output };
  const saved = save ? await save(output).catch(() => undefined) : undefined;
  const lines = output.replace(/\n$/, "").split("\n").length.toLocaleString("en-US");
  // In characters at this output's own rate, so text in a script that takes more tokens is cut shorter.
  const keep = Math.floor((output.length / tokens) * limit * 0.8);
  const head = output.slice(0, Math.floor(keep * 0.65)).replace(/\n[^\n]*$/, "");
  const tail = output.slice(output.length - Math.floor(keep * 0.35)).replace(/^[^\n]*\n/, "");
  const note = saved
    ? `[${lines} lines, about ${tokens.toLocaleString("en-US")} tokens: too big for your window. The whole output is saved at ${saved}. Read it in pieces: grep -n 'word' ${saved}, sed -n '120,180p' ${saved}, tail -n 40 ${saved}.]`
    : `[${lines} lines, about ${tokens.toLocaleString("en-US")} tokens: too big for your window, so the middle is left out.]`;
  return { text: `${head}\n…\n${note}\n…\n${tail}`, saved };
}

/** A request's size: its text, tool calls and results, and tool definitions. Images and PDFs aren't counted. */
export function requestTokens(req: LoopRequest): number {
  let text = req.system + (req.tools ? JSON.stringify(req.tools) : "");
  for (const m of req.messages) text += `\n${contentText(m.content)}`;
  return estimateTokens(text);
}

function contentText(c: Msg["content"]): string {
  if (typeof c === "string") return c;
  return c
    .map((b) =>
      b.type === "text" ? (b.text ?? "") : b.type === "tool_use" ? `${b.name} ${JSON.stringify(b.input ?? {})}` : b.type === "tool_result" ? resultText(b.content) : b.type === "image" || b.type === "document" ? "" : JSON.stringify(b),
    )
    .join("\n");
}
const resultText = (c: unknown): string => (typeof c === "string" ? c : Array.isArray(c) ? c.map((x: { text?: string }) => x.text ?? "").join("\n") : JSON.stringify(c ?? ""));
const textOf = (content: Block[]) => content.filter((b) => b.type === "text").map((b) => b.text ?? "").join("");

// ── Asking the user (Squiggle's docs/failures.md case 19) ─────────────────

const TOOL_TEXT = /<\/?tool_call>|^[`\s]*(json)?\s*\{\s*"name"\s*:/;
const ASKS = /\b(?:please|kindly|could you|can you|would you|let me know|tell me|i need (?:you to|to know|the|your|more)|do you want|should i)\b[^.!?]*$/i;
/** A step that ends on a question to the user instead of a result: its last sentence ends in "?", or asks for something only they can give. */
export function asksUser(text: string): boolean {
  const t = text.replace(/[\s*_`)]+$/, "").trim();
  if (!t || TOOL_TEXT.test(t)) return false;
  const last = t.split(/\n+/).pop()!.split(/(?<=[.!])\s+/).pop()!;
  if (/\?$/.test(last)) return true;
  return ASKS.test(last.replace(/[.!:]+$/, "")) && /\b(?:provide|tell|confirm|choose|pick|specify|share|let me know|which|what|want|should|need)\b/i.test(last);
}

/** "continue", "keep going", "go on": what picks a paused plan back up. */
export const GO_ON = /^\s*(?:ok(?:ay)?[,.!\s]*)?(?:continue|keep going|go on|go ahead|resume|carry on|yes,? (?:continue|keep going|go on))\b/i;

/** Steps as given: a list of strings, a JSON list, or lines. */
function normSteps(steps: unknown): string[] {
  let list: unknown = steps;
  if (typeof steps === "string") {
    try {
      list = JSON.parse(steps);
    } catch {
      list = steps.split(/\n+/);
    }
  }
  if (!Array.isArray(list)) return [];
  return list
    .map((x) => (x && typeof x === "object" ? String((x as { text?: unknown }).text ?? "") : String(x ?? "")))
    .map((s) => s.replace(/^\s*(?:\d+[.)]|[-*•])\s*/, "").replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .slice(0, MAX_STEPS);
}

/** A step's result: one to three lines. */
const cleanResult = (s: string) => {
  const t = s.trim().split("\n").filter((l) => l.trim()).slice(0, 3).join("\n");
  return t.length > 400 ? `${t.slice(0, 399)}…` : t || "(no result given)";
};

// ── The loop ─────────────────────────────────────────────────────────────

export interface TurnInput {
  profile: Profile;
  system: string;
  /** The turn's first context as messagePrompt made it: the packet, the recent turns and the message (its files on it). */
  messages: Msg[];
  /** The calls made for the model before it saw the message (messagePrompt's prefetch), sent after `messages`. */
  prefetch?: Msg[];
  /** The message as text, for a plan's step contexts. */
  request: string;
  /** The front end's tools for the next request; they can change during a turn (a web tool turned on by an OK). */
  tools: () => ToolDef[];
  /** One model call. Throw ContextFullError when the request doesn't fit, and the turn carries on fresh. */
  call(req: LoopRequest): Promise<ModelReply>;
  runTool(call: { id: string; name: string; input: Record<string, unknown> }): Promise<ToolOutcome>;
  /** The request's real size in tokens, when the front end can count it (the on-device model); estimated otherwise. */
  count?(req: LoopRequest): Promise<number> | number;
  /** Keeps a whole tool output somewhere the model's tools can read it, and says where (the shell's /tmp/out). */
  save?(output: string): Promise<string>;
  /** Rounds of tool calls per context; then one last round with tools off. No cap when left out. */
  maxRounds?: number;
  /** The previous reply's call log, which messagePrompt put in as a recent_calls call. */
  lastCalls?: CallGist[];
  /** The previous reply's plan, if it waited on an answer or was paused. */
  lastTask?: Task;
  /** Each model reply as it comes, for showing server tools' calls. */
  onReply?(content: Block[]): void;
  /** What the loop itself did (planned, finished a step, started fresh), and calls it refused without running (`call`), for the tool list. */
  onEvent?(e: { tool: string; label: string; output?: string; isError?: boolean; call?: { id: string; name: string; input: Record<string, unknown> } }): void;
  signal?: AbortSignal;
}

export interface TurnOutcome {
  answer: string;
  /** What the model wrote along the way, in order. */
  said: string[];
  /** Every call of the turn with its gist, plus what the plan did. */
  log: CallGist[];
  /** The plan, when it's waiting on the user or paused: save it with the turn and pass it back as lastTask. */
  task?: Task;
  /** Front-end tool calls that ran. */
  toolCalls: number;
  /** Fresh contexts started for room. */
  chains: number;
}

/** An error out of runTurn carries what the turn got done, so a front end can keep it. */
export type TurnError = Error & { turn?: Pick<TurnOutcome, "said" | "log" | "toolCalls"> };

type Ctx = { kind: "chat" | "step" | "final"; system: string; messages: Msg[]; step?: number };
type Chain = { kind: "chain"; summary?: string; next?: string; lastRound?: Msg[]; logAt: number };
type Outcome = { kind: "answer"; text: string } | Chain | { kind: "plan"; goal: string; steps: string[] } | { kind: "done"; result: string };

export async function runTurn(input: TurnInput): Promise<TurnOutcome> {
  const t = new Turn(input);
  try {
    return await t.run();
  } catch (err) {
    if (err && typeof err === "object") Object.assign(err, { turn: { said: t.said, log: t.log, toolCalls: t.toolCalls } });
    throw err;
  }
}

class Turn {
  said: string[] = [];
  log: CallGist[] = [];
  toolCalls = 0;
  chains = 0;
  /** The model's own latest checkpoint summary, and where the log stood then: it replaces the gists before it. */
  summary = "";
  logMark = 0;
  task?: Task;
  p: Profile;
  i: TurnInput;
  constructor(i: TurnInput) {
    this.i = i;
    this.p = i.profile;
  }

  private get small() {
    return managed(this.p) && this.i.tools().length > 0;
  }

  private system() {
    return this.small ? `${this.i.system}\n\n${upfrontNote(this.p, Boolean(this.i.save))}` : this.i.system;
  }

  async run(): Promise<TurnOutcome> {
    const last = this.i.lastTask;
    if (last && (last.status === "waiting" || (last.status === "stopped" && GO_ON.test(this.i.request)))) {
      const task: Task = { ...last, steps: last.steps.map((s) => ({ ...s })), answers: [...(last.answers ?? [])] };
      if (last.status === "waiting") task.answers!.push({ q: last.question ?? "", a: this.i.request });
      for (const s of task.steps) if (s.status === "asked") s.status = "todo";
      task.status = "active";
      delete task.question;
      return this.steps(task);
    }
    const base = [...this.i.messages, ...(this.i.prefetch ?? [])];
    let out = await this.context({ kind: "chat", system: this.system(), messages: base });
    for (;;) {
      if (out.kind === "plan") return this.steps({ goal: out.goal, request: this.i.request, steps: out.steps.map((text) => ({ text, status: "todo" })), status: "active" });
      if (out.kind !== "chain") return this.finish(out.kind === "answer" ? out.text : "");
      if (this.chains >= MAX_CHAINS) return this.capped();
      out = await this.context(await this.fresh(out, (extra) => [...this.i.messages, ...extra], [this.i.prefetch ?? []], "chat"));
    }
  }

  private finish(answer: string, task?: Task): TurnOutcome {
    return { answer, said: this.said, log: this.log, task, toolCalls: this.toolCalls, chains: this.chains };
  }

  /** Out of fresh contexts: stop and ask whether to go on. The log goes with the turn, so "continue" picks up from it. */
  private capped(): TurnOutcome {
    this.i.onEvent?.({ tool: "checkpoint", label: `paused after ${MAX_CHAINS} fresh contexts` });
    if (this.task) this.task.status = "stopped";
    const so = renderCalls(this.log, Number.isFinite(this.p.contextWindow) ? this.p.contextWindow * 0.15 : 2000);
    const note = `This is taking more room than I have: I've started fresh ${MAX_CHAINS} times on it.${so ? ` Here's where it stands:\n${so}` : ""}\n\nWant me to keep going? Say "continue" and I'll pick up from here.`;
    return this.finish([...this.said, note].join("\n\n"), this.task);
  }

  /** The user message steps and the final reply work from: the message itself, or the plan's request when it resumes. */
  private requestMsg(task: Task): Msg {
    const first = this.i.lastTask && task.request !== this.i.request ? undefined : this.i.messages.at(-1);
    return first?.role === "user" ? first : { role: "user", content: task.request };
  }

  private planPair(task: Task, text: string): Msg[] {
    const id = "toolu_beep_plan";
    return [
      { role: "assistant", content: [{ type: "tool_use", id, name: "plan", input: { goal: task.goal, steps: task.steps.map((s) => s.text) } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: text }] },
    ];
  }

  private stepText(task: Task, n: number): string {
    const lines = task.steps.map((s, i) => `${i + 1}. [${i === n ? "now" : s.status === "done" ? "done" : "todo"}] ${s.text}${s.result ? ` → ${s.result}` : ""}`);
    const answers = task.answers?.length ? `\n\nThe user answered your questions (their words):\n${task.answers.map((a) => `- You asked: ${a.q}\n  They said: ${a.a}`).join("\n")}` : "";
    return `Goal: ${task.goal}\n\nPlan:\n${lines.join("\n")}${answers}\n\nThis is a fresh context for step ${n + 1}. Work on it now: ${task.steps[n]!.text}\nWhen it's finished, call done with what later steps need, in one to three lines. If only the user can tell you something, ask them in plain words and stop.`;
  }

  private async steps(task: Task): Promise<TurnOutcome> {
    this.task = task;
    this.i.onEvent?.({ tool: "plan", label: `planned ${task.steps.length} ${task.steps.length === 1 ? "step" : "steps"}: ${oneLine(task.goal, 80)}`, output: task.steps.map((s, i) => `${i + 1}. ${s.text}`).join("\n") });
    this.log.push({ call: `plan(“${oneLine(task.goal, 80)}”)`, gist: `${task.steps.length} steps: ${oneLine(task.steps.map((s) => s.text).join("; "), GIST_CHARS)}` });
    const user = this.requestMsg(task);
    for (;;) {
      const n = task.steps.findIndex((s) => s.status !== "done");
      if (n < 0) break;
      const step = task.steps[n]!;
      const prefix = () => [user, ...this.planPair(task, this.stepText(task, n))];
      let out = await this.context({ kind: "step", system: this.system(), messages: prefix(), step: n });
      while (out.kind === "chain") {
        if (this.chains >= MAX_CHAINS) return this.capped();
        out = await this.context(await this.fresh(out, (extra) => [...prefix(), ...extra], [], "step", n));
      }
      if (out.kind === "plan") {
        // A revision: finished steps keep their results; the next unfinished one starts fresh.
        const done = new Map(task.steps.filter((s) => s.status === "done").map((s) => [s.text.toLowerCase(), s]));
        task.steps = out.steps.map((text) => done.get(text.toLowerCase()) ?? { text, status: "todo" });
        task.goal = out.goal || task.goal;
        task.revisions = (task.revisions ?? 0) + 1;
        this.i.onEvent?.({ tool: "plan", label: `revised the plan (${task.steps.length} steps)` });
        this.log.push({ call: "plan (revised)", gist: oneLine(task.steps.map((s) => s.text).join("; "), GIST_CHARS) });
        continue;
      }
      if (out.kind === "answer" && asksUser(out.text)) {
        // A question to the user pauses the plan and asks it; the next message is the answer (Squiggle case 19).
        step.status = "asked";
        task.status = "waiting";
        task.question = out.text.trim();
        this.i.onEvent?.({ tool: "ask", label: `asked you: ${oneLine(task.question, 60)}` });
        this.log.push({ call: `step ${n + 1} asked the user`, gist: oneLine(task.question, GIST_CHARS) });
        return this.finish(task.question, task);
      }
      step.result = cleanResult(out.kind === "done" ? out.result : out.kind === "answer" ? out.text : "");
      step.status = "done";
      this.i.onEvent?.({ tool: "done", label: `step ${n + 1} done: ${oneLine(step.text, 60)}`, output: step.result });
      this.log.push({ call: `step ${n + 1} done: ${oneLine(step.text, 80)}`, gist: oneLine(step.result, GIST_CHARS) });
    }
    task.status = "done";
    const results = task.steps.map((s, i) => `${i + 1}. ${s.text} → ${s.result ?? "(no result)"}`).join("\n");
    const out = await this.context({ kind: "final", system: this.system(), messages: [user, ...this.planPair(task, `Goal: ${task.goal}\n\nEvery step is done. What each step found:\n${results}\n\nWrite your reply to the user's message now, from these results. No more tool calls.`)] });
    const text = out.kind === "answer" ? out.text : "";
    // A blank final reply falls back to the steps' own results, so the work isn't lost (Squiggle case 17).
    return this.finish(text.trim() ? text : `Here's what I found for "${oneLine(task.goal, 120)}":\n\n${task.steps.map((s) => `- ${s.text}: ${s.result}`).join("\n")}`);
  }

  /**
   * The fresh context a chain starts: the start of the context (`head`), a checkpoint call carrying the note, and the
   * round it was on when there's room for it. The note is the model's own summary when it checkpointed, else the log
   * as gists plus what it wrote. When that doesn't fit, the round becomes gists too, then `optional` parts go.
   */
  private async fresh(out: Chain, head: (extra: Msg[]) => Msg[], optional: Msg[][], kind: Ctx["kind"], step?: number): Promise<Ctx> {
    this.chains++;
    const n = this.chains;
    const own = out.summary !== undefined;
    if (own) {
      this.summary = out.summary!.trim();
      this.logMark = this.log.length;
    }
    const budget = Number.isFinite(this.p.contextWindow) ? this.p.contextWindow * 0.25 : 4000;
    const wrote = this.said.length && !own ? `\n\nWhat you wrote so far:\n${oneLine(this.said.join(" "), 600)}` : "";
    const noteFor = (upTo: number) => {
      const calls = renderCalls(this.log.slice(this.logMark, upTo), budget);
      return [this.summary, calls ? `Calls so far, each with a gist of what it returned:\n${calls}` : ""].filter(Boolean).join("\n\n") + wrote || "(nothing done yet)";
    };
    const nextFor = (round: boolean) => out.next?.trim() || (round ? "Carry on with the user's message from the round below." : "Carry on with the user's message from here.");
    const pair = (summary: string, next: string): Msg[] => {
      const id = `toolu_beep_checkpoint_${n}`;
      return [
        { role: "assistant", content: [{ type: "tool_use", id, name: "checkpoint", input: { summary, next } }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: `Saved. This is fresh context ${n} of ${MAX_CHAINS + 1} for this reply; what came before it is in your summary. ${next}` }] },
      ];
    };
    const label = own ? `checkpointed: carrying on fresh (${n} of ${MAX_CHAINS})` : `out of room: carried on in a fresh context (${n} of ${MAX_CHAINS})`;
    const tries: Msg[][] = [];
    const extras = optional.filter((x) => x.length);
    // The round it was on comes whole only when that leaves room to work; otherwise it's gists like the rest.
    if (out.lastRound && !own) tries.push(head([...extras.flat(), ...pair(noteFor(out.logAt), nextFor(true)), ...out.lastRound]));
    const roomy = tries.length;
    for (let drop = 0; drop <= extras.length; drop++) tries.push(head([...extras.slice(drop).flat(), ...pair(noteFor(this.log.length), nextFor(false))]));
    const system = this.system();
    let pick = tries.at(-1)!;
    for (const [k, messages] of tries.entries()) {
      if (await this.fits({ system, messages, tools: this.offered(kind), maxTokens: this.p.answerTokens }, k < roomy ? 0.4 : 0)) {
        pick = messages;
        break;
      }
    }
    const cp = (pick.find((m) => Array.isArray(m.content) && m.content.some((b) => b.name === "checkpoint" && b.id === `toolu_beep_checkpoint_${n}`))?.content as Block[])[0]!.input as { summary: string };
    this.i.onEvent?.({ tool: "checkpoint", label, output: cp.summary });
    return { kind, system, messages: pick, step };
  }

  /** The tools a request offers: the front end's, then the loop's own where they apply, plus any its messages already call. */
  private offered(kind: Ctx["kind"], messages: Msg[] = []): ToolDef[] {
    const front = this.i.tools();
    if (!front.length) return [];
    const want = new Set<string>();
    if (this.small) {
      want.add("checkpoint");
      if (kind !== "final") want.add("plan");
      if (kind === "step") want.add("done");
    }
    for (const m of messages) if (Array.isArray(m.content)) for (const b of m.content) if (b.type === "tool_use" && b.name) want.add(b.name);
    return [...front, ...HARNESS.filter((h) => want.has(h.name) && !front.some((f) => f.name === h.name))];
  }

  private async tokens(req: LoopRequest) {
    return (await this.i.count?.(req)) ?? requestTokens(req);
  }

  /** Fits the window with room for the reply, and `spare` of the window still free. */
  private async fits(req: LoopRequest, spare = 0) {
    if (!Number.isFinite(this.p.contextWindow)) return true;
    // A little slack for the budget line added after counting.
    return (await this.tokens(req)) + this.p.answerTokens + (this.small ? 40 : 0) + spare * this.p.contextWindow <= this.p.contextWindow;
  }

  /** Runs one context until it answers, chains, plans or finishes its step. */
  private async context(c: Ctx): Promise<Outcome> {
    const messages = c.messages;
    const start = messages.length;
    const maxRounds = c.kind === "final" ? 0 : (this.i.maxRounds ?? Infinity);
    let rounds = 0;
    let retried = false;
    let cutCalls = 0;
    let repeats = 0;
    // Each call in the last round, with how many rounds in a row it has been made.
    let streaks = new Map<string, number>();
    let roundAt = start;
    let logAt = this.log.length;
    let system = c.system;
    if (this.small && Number.isFinite(this.p.contextWindow)) {
      const used = await this.tokens({ system, messages, tools: this.offered(c.kind, messages), maxTokens: this.p.answerTokens });
      system = `${system}\n\n${budgetLine(used + 30, this.p)}`;
    }
    for (;;) {
      const canCall = rounds < maxRounds && !retried && repeats < MAX_REPEATS;
      const tools = this.offered(c.kind, messages);
      // The final reply's prompt already says to write it; elsewhere a forced last round says so (core's LAST_ROUND_NOTE).
      const note = tools.length && !canCall && c.kind !== "final";
      const req: LoopRequest = {
        system,
        messages: note ? withNote(messages as { role: string; content: unknown }[], LAST_ROUND_NOTE) as Msg[] : messages,
        ...(tools.length ? { tools } : {}),
        ...(tools.length && !canCall ? { toolChoice: "none" as const } : {}),
        maxTokens: replyTokens(this.p),
      };
      const ownRounds = messages.length > start;
      if (ownRounds && !(await this.fits(req))) return { kind: "chain", lastRound: messages.slice(roundAt), logAt };
      let reply: ModelReply;
      try {
        reply = await this.i.call(req);
      } catch (err) {
        if (err instanceof ContextFullError && ownRounds) return { kind: "chain", lastRound: messages.slice(roundAt), logAt };
        throw err;
      }
      if (this.i.signal?.aborted) throw new DOMException("Aborted", "AbortError");
      const content = (reply.content ?? []) as Block[];
      this.i.onReply?.(content);
      // The whole content goes back as it came (thinking, server tool results), so the next call can carry on.
      messages.push({ role: "assistant", content });
      const text = textOf(content);
      // A hidden topics line (#28) isn't something the model said, and a reply that's only that line is empty.
      const shown = splitTopics(text).reply.trim();
      if (shown) this.said.push(shown);
      if (reply.stop_reason === "pause_turn") continue;
      const calls = content.filter((b) => b.type === "tool_use");
      // A call cut off at the reply's length limit (a whole file written in one command) is incomplete and never runs.
      // Ending the turn there left "I'll build it now" and nothing built: say so, and it goes on in smaller pieces.
      if (reply.stop_reason === "max_tokens" && calls.length && canCall && cutCalls < MAX_CUT_CALLS) {
        cutCalls++;
        const cut = CUT_CALL(replyTokens(this.p));
        for (const b of calls) this.i.onEvent?.({ tool: b.name ?? "", label: callText(b.name ?? "", b.input ?? {}), output: cut, isError: true, call: { id: b.id ?? "", name: b.name ?? "", input: b.input ?? {} } });
        messages.push({ role: "user", content: calls.map((b) => ({ type: "tool_result", tool_use_id: b.id, content: cut, is_error: true })) });
        continue;
      }
      if (reply.stop_reason !== "tool_use" || !calls.length || !canCall) {
        // A reply sometimes ends with no text, most often right after tool results: once more with tools off and the
        // last-round note, so it has to say something.
        if (tools.length && !shown && !retried && c.kind !== "final") {
          messages.pop();
          retried = true;
          continue;
        }
        return { kind: "answer", text };
      }
      // The loop's own tools end the context; anything else in the same reply waits.
      const own = (name: string) => calls.find((b) => b.name === name);
      const plan = own("plan");
      if (plan && (c.kind === "chat" || c.kind === "step")) {
        const steps = normSteps(plan.input?.steps);
        const goal = oneLine(String(plan.input?.goal ?? ""), 200);
        const stale = c.kind === "step" && (this.task?.revisions ?? 0) >= MAX_REVISIONS;
        if (steps.length && !stale) return { kind: "plan", goal: goal || oneLine(this.i.request, 200), steps };
      }
      const done = own("done");
      if (done && c.kind === "step") return { kind: "done", result: String(done.input?.result ?? "") || text };
      const cp = own("checkpoint");
      if (cp) return { kind: "chain", summary: String(cp.input?.summary ?? "") || text, next: String(cp.input?.next ?? ""), logAt: this.log.length };
      roundAt = messages.length - 1;
      logAt = this.log.length;
      const results: Block[] = [];
      let ran = false;
      const next = new Map<string, number>();
      let refusedRepeat = false;
      for (const b of calls) {
        const input = b.input ?? {};
        let out: ToolOutcome;
        const key = `${b.name}\n${JSON.stringify(input)}`;
        next.set(key, (streaks.get(key) ?? 0) + 1);
        const repeat = next.get(key)! > SAME_CALL_RUNS;
        if (repeat) (repeats++, (refusedRepeat = true));
        // A call to a tool this round didn't offer (made up, or a web stand-in on a provider without web tools), or one
        // whose arguments couldn't be read, comes back as an error and never runs.
        const refused = !tools.some((t) => t.name === b.name) ? `There's no tool named ${b.name} here.` : (b.error ?? (repeat ? REPEAT(SAME_CALL_RUNS) : undefined));
        if (refused) {
          out = { output: refused, isError: true };
          this.i.onEvent?.({ tool: b.name ?? "", label: callText(b.name ?? "", input), output: refused, isError: true, call: { id: b.id ?? "", name: b.name ?? "", input } });
        } else if (b.name === "recent_calls") out = { output: recentCallsText(this.i.lastCalls ?? [], this.p) };
        else if (b.name === "plan") out = { output: steps0(b) ? `The plan has been revised ${MAX_REVISIONS} times; it stands. Work on the current step.` : "Give the steps as a list of short lines.", isError: true };
        else if (b.name === "done") out = { output: "done only ends a step of a plan. Call it again with the step's result.", isError: true };
        else {
          out = await this.i.runTool({ id: b.id ?? "", name: b.name ?? "", input }).catch((e) => ({ output: String(e?.message ?? e), isError: true }));
          if (this.i.signal?.aborted) throw new DOMException("Aborted", "AbortError");
          ran = true;
          this.toolCalls++;
        }
        const fit = await fitOutput(out.output, this.p, this.i.save);
        if (!["recent_calls", "plan", "done"].includes(b.name ?? "")) this.log.push({ call: callText(b.name ?? "", input), gist: gistOf(out.output, { isError: out.isError, saved: fit.saved }) });
        results.push({ type: "tool_result", tool_use_id: b.id, content: fit.text, ...(out.isError ? { is_error: true } : {}) });
      }
      // A refused repeat uses up a round, as running it would have.
      if (ran || refusedRepeat) rounds++;
      streaks = next;
      messages.push({ role: "user", content: results });
      // The budget line and low-room note ride on the round's last result.
      if (this.small) {
        const used = await this.tokens({ system, messages, tools, maxTokens: this.p.answerTokens });
        const last = results.at(-1)!;
        last.content = `${last.content}\n\n[${budgetLine(used + 30, this.p)}]`;
      }
    }
  }
}

/** A plan call with steps (so refused for revisions, not for its shape). */
const steps0 = (b: Block) => normSteps(b.input?.steps).length > 0;
