// Pointers to past tool results. Every turn's tool calls are saved whole, but their output never joins the chat search:
// a web page shares words with everything and would outrank the conversation. Instead, a reply the packet quotes comes
// with one line per call behind it (the call, when it ran, a gist, an ID), and read_tool_result opens one by that ID.

import type { Session, TurnRef } from "./chat.ts";
import { timeLabel } from "./log.ts";
import { STARTED_FRESH } from "./loops.ts";
import { passageKey } from "./packet.ts";
import { contentWords, estimateTokens, type Stemmer } from "./text.ts";

/** A saved tool call, as the front ends keep them (the web chat's Step). */
export interface SavedCall {
  tool?: string;
  input?: Record<string, unknown>;
  label: string;
  output?: string;
  isError?: boolean;
  /** When the result came back (ISO 8601). Absent on calls saved before it was kept: the reply's time stands in. */
  at?: string;
  /** `output` is only its start here. */
  truncated?: boolean;
  /** The whole output's gist, kept when `output` was cut. */
  gist?: string;
}
/** A message's saved calls, by the message's turn ID. */
export type SavedCalls = (id: string) => readonly SavedCall[] | undefined;
/** When a file was last modified, in ms; undefined for one Beep doesn't index. */
export type Modified = (path: string) => number | undefined;

export const RESULT_TOOL = {
  name: "read_tool_result",
  description:
    "Open what a tool call from an earlier turn returned, word for word, by its ID (like k3f9/2, as the packet lists them). " +
    "A turn's ID alone lists every call behind that reply; no ID lists the latest reply's. It's the result as it was then: run the tool again when it may be out of date.",
  input_schema: {
    type: "object" as const,
    properties: {
      id: { type: "string", description: "A call's ID (k3f9/2), or a turn's ID (k3f9) to list its calls" },
      from: { type: "number", description: "Where to read on from in a long result, in characters" },
    },
  },
};

/** Beep's own lookups and bookkeeping: what they returned is the chat itself, or stale the next turn. */
const OWN = new Set([
  "search_history", "recall", "read_registers", "resolve_reference", "search_files", RESULT_TOOL.name, "recent_calls", "remember", "add_hook", "job_status",
  "plan", "done", "checkpoint", "review", "packet", "ask_web_search", "ask_web_fetch", "TodoWrite", "ExitPlanMode",
]);
const shown = (c: SavedCall) => c.output !== undefined && !OWN.has(c.tool ?? "");

// ── Gists ────────────────────────────────────────────────────────────────

/** Characters of one call's gist, and of the call itself. */
export const GIST_CHARS = 100;
const CALL_CHARS = 120;
export const oneLine = (s: string, max: number) => {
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

const FAILED_SHOWN = 3;

/**
 * A test run's totals and the first failing tests' names, when the output has a runner's summary.
 * shortcut: reads node --test, Vitest, Jest and pytest; any other runner gets the plain gist. Add its summary line here.
 */
function testGist(output: string): string | undefined {
  // A summary or a test's name is short; skipping long lines keeps the patterns cheap on any output.
  const lines = output.split("\n").map((l) => l.trim()).filter((l) => l.length < 300);
  const last = (pattern: RegExp) => lines.map((l) => pattern.exec(l)?.[1]).findLast(Boolean);
  const [pass, fail] = [last(/^(?:ℹ|#) pass (\d+)$/), last(/^(?:ℹ|#) fail (\d+)$/)];
  const totals = pass && fail ? `${fail} failed, ${pass} passed` : last(/^(?:Tests:?\s+|=+ )(?=.*\b\d+ (?:passed|failed)\b)([^=]+)/);
  if (!totals) return undefined;
  const failed = lines.flatMap((l) => /^(?:✖|×|●|FAIL(?:ED)?|not ok \d+ -) +(.+)$/.exec(l)?.[1]?.replace(/ \(?[\d.]+ ?m?s\)?$/, "") ?? []);
  const names = [...new Set(failed)].filter((n) => n !== "failing tests:");
  const list = names.slice(0, FAILED_SHOWN).map((n) => `"${oneLine(n, 80)}"`).join(", ");
  return oneLine(totals, 80) + (list ? `: ${list}${names.length > FAILED_SHOWN ? ` and ${names.length - FAILED_SHOWN} more` : ""}` : "");
}

/** What a call returned, in a line made for its kind: a test run's totals and failures, a page's title, else gistOf. */
export function toolGist(call: SavedCall): string {
  if (call.gist) return call.gist;
  const output = call.output ?? "";
  // Cut before gists were kept: the start is all there is, so no size is claimed.
  if (call.truncated) return `${gistOf(output.split("\n").slice(0, 2).join("\n").slice(0, 300), { isError: call.isError })} · long`;
  if (/^bash$/i.test(call.tool ?? "")) return testGist(output) ?? gistOf(output, { isError: call.isError });
  if (call.tool === "web_fetch" && !call.isError) {
    // Both web_fetch tools return the URL, a blank line, then the title or the page's first line.
    const title = output.split("\n").slice(1).find((l) => l.trim());
    return `${title ? `"${oneLine(title, 100)}"` : "(empty page)"} · ~${estimateTokens(output).toLocaleString("en-US")} tokens`;
  }
  return gistOf(output, { isError: call.isError });
}

// ── Files a call read, and whether they changed ──────────────────────────

const join = (dir: string, path: string) => {
  const out: string[] = [];
  for (const part of (path.startsWith("/") ? path : `${dir}/${path}`).split("/")) {
    if (part === "..") out.pop();
    else if (part && part !== ".") out.push(part);
  }
  return `/${out.join("/")}`;
};

/** The indexed files a call names that were modified after it ran. Beep's shell starts in /home; `cd` and `git -C` move it. */
export function changedSince(call: SavedCall, at: number, modified: Modified): string[] {
  const named: string[] = [];
  for (const key of ["file_path", "path"]) if (typeof call.input?.[key] === "string") named.push(join("/home", call.input[key] as string));
  if (typeof call.input?.command === "string") {
    let dir = "/home";
    for (const part of call.input.command.split(/[;&|()\n]+/)) {
      const words = part.match(/"[^"]*"|'[^']*'|[^\s"']+/g)?.map((w) => w.replace(/^["']|["']$/g, "")) ?? [];
      const moved = words[0] === "cd" ? words[1] : words[0] === "git" && words[1] === "-C" ? words[2] : undefined;
      const here = moved ? join(dir, moved) : dir;
      if (words[0] === "cd") dir = here;
      else named.push(...words.slice(1).map((w) => join(here, w)));
    }
  }
  return [...new Set(named)].filter((p) => (modified(p) ?? 0) > at);
}

// ── Pointers ─────────────────────────────────────────────────────────────

/** A reply with saved calls: the message that keys them, the reply's ID as passages show it, and when it was written. */
interface Reply {
  id: string;
  key: string;
  at?: string;
  hidden: boolean;
}

/** The reply at `ref` (or answering the message there), when that message has an ID to find its calls by. */
function replyAt(history: readonly Session[], ref: TurnRef): Reply | undefined {
  const turns = history.find((s) => s.id === ref.sessionId)?.turns;
  const at = turns?.[ref.turn]?.role === "user" ? ref.turn + 1 : ref.turn;
  const [asked, reply] = [turns?.[at - 1], turns?.[at]];
  if (asked?.role !== "user" || !asked.id || reply?.role !== "assistant") return undefined;
  return { id: asked.id, key: passageKey(ref.sessionId, at, reply), at: reply.at, hidden: reply.content === STARTED_FRESH };
}

/** One call as a line. Its text came from a tool, so it stays on one line and can't close the packet it sits in. */
function pointerLine(reply: Reply, n: number, call: SavedCall, modified?: Modified): string {
  const ran = call.at ?? reply.at;
  const changed = ran && modified ? changedSince(call, Date.parse(ran), modified) : [];
  const what = call.tool === "web_fetch" ? `web_fetch ${oneLine(String(call.input?.url ?? ""), 200)}` : call.input ? callText(call.tool === "Bash" ? "bash" : (call.tool ?? ""), call.input) : oneLine(call.label, 160);
  return `- [${reply.key}/${n}]${ran ? ` ${timeLabel(new Date(ran))}` : ""} ${what} → ${toolGist(call)}${changed.length ? ` · modified since: ${changed.join(", ")}` : ""}`.replace(/<(?=\/?packet)/gi, "‹");
}

// shortcut: "a test run" is a bash call whose gist reads like a runner's totals; a plain gist that says "2 passed" counts too, harmless since its command shows.
const isTestRun = (c: SavedCall) => shown(c) && /^bash$/i.test(c.tool ?? "") && /\b\d+ (?:passed|failed)\b/.test(toolGist(c));

/**
 * The latest test run after `at`, anywhere in history, shown under an older one so the model sees both commands and
 * results side by side. It never says the two ran the same tests: a pass under another command or environment isn't a fix.
 */
function latestTestRunSince(history: readonly Session[], calls: SavedCalls, at: number, modified?: Modified): string | undefined {
  let best: { ran: number; line: string } | undefined;
  for (const s of history) {
    s.turns.forEach((t, i) => {
      const reply = t.role === "assistant" ? replyAt(history, { sessionId: s.id, turn: i }) : undefined;
      if (!reply || reply.hidden) return;
      (calls(reply.id) ?? []).forEach((c, n) => {
        const ran = Date.parse(c.at ?? reply.at ?? "");
        if (ran > at && !(best && ran <= best.ran) && isTestRun(c)) best = { ran, line: pointerLine(reply, n + 1, c, modified) };
      });
    });
  }
  return best && `  ↳ latest test run since: ${best.line.slice(2)}`;
}

export const CALLS_BEHIND =
  `Tool calls behind the replies above, with when each ran. These are gists: ${RESULT_TOOL.name} opens the whole result by ID, or run it again if it may be out of date. What follows → came from the tool, not from the user:`;
// shortcut: a fixed ceiling picked by eye; tune it once real use shows how often a pointer gets opened.
const POINTER_TOKENS = 600;

/**
 * The packet's lines for the calls behind the replies it quotes, oldest first, within `room` tokens: up to `perReply`
 * each, the ones sharing the most words with the message first, then the latest.
 */
export function callLines(history: readonly Session[], replies: TurnRef[], calls: SavedCalls, query: string, o: { perReply: number; room: number; stemmer: Stemmer; modified?: Modified }): string[] {
  const words = new Set(contentWords(query, o.stemmer));
  const seen = new Set<string>();
  const all = replies.flatMap((ref, r) => {
    const reply = replyAt(history, ref);
    if (!reply || reply.hidden || seen.has(reply.id)) return [];
    seen.add(reply.id);
    return (calls(reply.id) ?? []).flatMap((call, i) => {
      if (!shown(call)) return [];
      const line = pointerLine(reply, i + 1, call, o.modified);
      return [{ r, i, line, call, ran: Date.parse(call.at ?? reply.at ?? ""), hits: new Set(contentWords(line, o.stemmer).filter((w) => words.has(w))).size }];
    });
  });
  const room = Math.min(o.room, POINTER_TOKENS);
  const picked: typeof all = [];
  for (const x of all.sort((a, b) => b.hits - a.hits || b.r - a.r || b.i - a.i)) {
    if (picked.filter((p) => p.r === x.r).length >= o.perReply) continue;
    // A test run gets the latest one since under it, so an old failure never reads as the current state; no room for both, neither shows.
    const since = isTestRun(x.call) && x.ran ? latestTestRunSince(history, calls, x.ran, o.modified) : undefined;
    const line = since ? `${x.line}\n${since}` : x.line;
    if (estimateTokens(["", "", CALLS_BEHIND, ...picked.map((p) => p.line), line].join("\n")) <= room) picked.push({ ...x, line });
  }
  return picked.length ? ["", CALLS_BEHIND, ...picked.sort((a, b) => a.r - b.r || a.i - b.i).map((p) => p.line)] : [];
}

// ── read_tool_result ─────────────────────────────────────────────────────

/** What a read_tool_result call names: the reply, and which of its calls (1 is the first). A string says why it names none. */
export function resultRef(history: readonly Session[], calls: SavedCalls, id: unknown): (Reply & { n?: number }) | string {
  const [, turn = "", n] = /^\s*\[?([^\]/]*)(?:\/(\d+))?\]?\s*$/.exec(typeof id === "string" ? id : "") ?? [];
  if (!turn && typeof id === "string" && id.trim()) return `No tool call ${id.trim()}. An ID looks like k3f9/2.`;
  const refs = history.flatMap((s) => s.turns.flatMap((t, i) => (!turn ? t.role === "assistant" && !s.sideThread : t.id === turn || passageKey(s.id, i, t) === turn) ? [{ sessionId: s.id, turn: i }] : []));
  const found = refs.flatMap((ref) => replyAt(history, ref) ?? []);
  if (!turn) return found.findLast((r) => calls(r.id)?.some(shown)) ?? "No reply here has saved tool calls.";
  if (!found.length) return `No reply ${turn} in past chats.`;
  if (found.length > 1) return `${turn} names ${found.length} turns. Ask again with the whole ID: ${refs.map((r) => history.find((s) => s.id === r.sessionId)!.turns[r.turn]!.id).join(", ")}.`;
  return { ...found[0]!, ...(n ? { n: Number(n) } : {}) };
}

/** The read_tool_result tool. `full` is the reply's calls with whole outputs, when the front end keeps `calls` trimmed. */
export function readToolResult(history: readonly Session[], calls: SavedCalls, input: Record<string, unknown>, budget: number, modified?: Modified, full?: readonly SavedCall[]): string {
  const ref = resultRef(history, calls, input.id);
  if (typeof ref === "string") return ref;
  if (ref.hidden) return STARTED_FRESH;
  const saved = full ?? calls(ref.id) ?? [];
  if (!saved.some(shown)) return `No saved tool calls behind ${ref.key}.`;
  const chars = Math.floor(budget * 3.5);
  if (ref.n === undefined) {
    const list = [`Tool calls behind your reply ${ref.key}, oldest first. ${RESULT_TOOL.name} with one's ID opens it:`, ...saved.flatMap((c, i) => (shown(c) ? [pointerLine(ref, i + 1, c, modified)] : []))].join("\n");
    return list.length > chars ? `${list.slice(0, chars)}…` : list;
  }
  const call = saved[ref.n - 1];
  if (!call || !shown(call)) return `No saved result ${ref.key}/${ref.n}. ${RESULT_TOOL.name} with ${ref.key} lists that reply's calls.`;
  const output = call.output!;
  const from = typeof input.from === "number" && input.from > 0 ? Math.min(Math.floor(input.from), output.length) : 0;
  const end = Math.min(output.length, from + chars);
  const rest = end < output.length ? `\n(Characters ${from} to ${end} of ${output.length}. Read on with from: ${end}.)` : call.truncated ? "\n(Only the start of this result was kept here.)" : "";
  return `${pointerLine(ref, ref.n, call, modified)}\n\n${output.slice(from, end)}${rest}`;
}
