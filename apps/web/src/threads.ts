// Side threads: a conversation branched off one message of the main chat. No DOM, so it tests in Node.
//
// A thread's model sees the message it hangs off, a packet searched from the main chat (and other threads), and the
// thread's own turns word for word. It has the same tools as the main chat, so it acts on what's decided there.
// "Wrap up" writes a short record of what was decided and done, which shows in the main chat and joins its packets.
// Threads never wrapped up are listed in every main-chat packet as loose ends.

import { isTurnId, legacyDay, ownWords, mergeTurns, messagePrompt, newTurn, ruleSources, sessionsOf, splitTopics, systemPrompt, type LogTurn, type Session } from "@beep/core";
import { ATTACHED, attachedNote, dayLabel, ownWeb, PROFILE, reviewTurn, runModel, trimSteps, turnProfile, turnTools, withAttachments, type TurnOptions, type Step } from "./chat.ts";
import { fileIndex, type ToolContext } from "./tools.ts";

export interface Thread {
  id: string;
  /** ID of the main-chat turn it hangs off ("2026/11/27 (Fri)#4" before the turn log; store.ts rekeys those). */
  parent: string;
  parentRole: "user" | "assistant";
  parentText: string;
  title: string;
  /** The day it started, as a session id. */
  day: string;
  /** The thread's own turns, with IDs and times like the main chat's (store.ts gives older ones IDs). */
  turns: LogTurn[];
  /** Tool calls behind each answer, by its message's turn ID (by index before the turn log; store.ts moves those). */
  steps?: Record<string, Step[]>;
  /** The wrap-up record, once wrapped. */
  wrap?: string;
  /** ID of the main-chat turn the record shows after (the latest one when it was wrapped). */
  after?: string;
}

const clip = (text: string, n: number) => (text.length > n ? `${text.slice(0, n - 1).trimEnd()}…` : text);

/** A main-chat message's markdown source by its turn ID, without the attached-files note: what Copy and "Branch from here" use. */
export const turnText = (log: readonly LogTurn[], id: string): string | undefined => log.find((t) => t.id === id)?.content.replace(ATTACHED, "");

export function newThread(parent: string, parentRole: Thread["parentRole"], parentText: string, now = new Date()): Thread {
  return { id: `t${now.getTime().toString(36)}`, parent, parentRole, parentText, title: "", day: dayLabel(now), turns: [] };
}

const isThread = (v: unknown): v is Thread => {
  const t = v as Thread;
  return !!t && [t.id, t.parent, t.parentText, t.title, t.day].every((x) => typeof x === "string") && (t.parentRole === "user" || t.parentRole === "assistant") &&
    Array.isArray(t.turns) && t.turns.every((x) => (x?.role === "user" || x?.role === "assistant") && typeof x.content === "string") &&
    (t.steps === undefined || (typeof t.steps === "object" && Object.values(t.steps ?? {}).every(Array.isArray)));
};
/** The threads in imported data that have the shape the chat reads. */
export const asThreads = (v: unknown): Thread[] => (Array.isArray(v) ? v.filter(isThread) : []);

/** Another tab's saved threads merged into this tab's, in place: threads and turns it lacks. Returns whether any came in. */
export function mergeThreads(into: Thread[], saved: readonly Thread[]): boolean {
  let changed = false;
  for (const s of saved) {
    if (!s.turns.every((t) => isTurnId(t.id))) continue; // from before turn IDs: this tab's copy was moved to them on load
    const mine = into.find((t) => t.id === s.id);
    if (!mine) into.push(s);
    else {
      const { added } = mergeTurns(mine.turns, s.turns);
      const wrapped = !!s.wrap && !mine.wrap && s.turns.length === mine.turns.length;
      if (!added.length && !wrapped) continue;
      if (s.steps) mine.steps = { ...s.steps, ...mine.steps };
      mine.title ||= s.title;
      // The record belongs to whichever copy has the last word.
      if (added.length && mine.turns.length > s.turns.length) delete mine.wrap, delete mine.after;
      else if (s.wrap) (mine.wrap = s.wrap), (mine.after = s.after);
    }
    changed = true;
  }
  return changed;
}

/** The session id a thread's turns go by in the main chat's search (and its remembered notes). */
export const threadSessionId = (t: Thread) => `${t.day} · side thread “${t.title}”`;

/** Threads as sessions, so the main chat's packet search can find what was said in them. */
export function threadSessions(threads: Thread[]): Session[] {
  return threads
    .filter((t) => t.turns.length)
    .map((t) => ({
      id: threadSessionId(t),
      date: t.day,
      sideThread: true,
      // No times, so a side thread is never the main chat's current session. Each turn keeps its own day, so its topics
      // count from when it was said, not from when the thread started.
      turns: [
        ...t.turns.map(({ role, content, id, at, legacy, topics }) => ({ role, content, id, date: legacyDay({ at, legacy }) ?? dayLabel(new Date(at)), ...(topics ? { topics } : {}) })),
        ...(t.wrap ? [{ role: "assistant" as const, content: `Wrap-up: ${t.wrap}` }] : []),
      ],
    }));
}

/** The note on every main-chat packet: open threads as loose ends, and threads wrapped today with their record. */
export function threadsNote(threads: Thread[], today: string): string {
  const open = threads.filter((t) => t.turns.length && !t.wrap).slice(-10);
  const wrapped = threads.filter((t) => t.wrap && t.day === today);
  if (!open.length && !wrapped.length) return "";
  const out = ["Side threads (branched off messages in this chat):"];
  for (const t of open) out.push(`- Open, not wrapped up: “${t.title}”, last said: ${clip(t.turns.at(-1)!.content.replace(/\s+/g, " "), 140)}`);
  for (const t of wrapped) out.push(`- Wrapped up: “${t.title}”: ${t.wrap}`);
  return out.join("\n");
}

/** The few main-chat turns right before the forked message, so "this" and "that" in it still point somewhere. */
function forkContext(t: Thread, log: readonly LogTurn[]): string {
  // Only from the forked message's own session: turns from an earlier one aren't what "this" points at.
  const turns = sessionsOf(log).find((s) => s.turns.some((x) => x.id === t.parent))?.turns ?? [];
  const at = turns.findIndex((x) => x.id === t.parent);
  const before = turns.slice(Math.max(0, at - 4), at);
  return before.length ? `Just before it in the main chat:\n${before.map((x) => `${x.role}: ${clip(x.content.replace(/\s+/g, " "), 300)}`).join("\n")}\n` : "";
}

const threadSystem = (t: Thread, today: string, opts: Pick<TurnOptions, "model" | "provider">, log: readonly LogTurn[] = []) =>
  systemPrompt({
    tools: turnTools(opts),
    today,
    ownWeb: ownWeb(opts),
    notes: [
      "This is a side thread the user branched off one message in the main chat, to talk about it on its own. " +
        forkContext(t, log) +
        `That message (${t.parentRole === "user" ? "theirs" : "yours"}):\n"""\n${t.parentText}\n"""\n` +
        "Stay on it. Use your tools here to act on what you two decide. When the user wraps up, a short record of this thread goes back to the main chat.",
    ],
  });

/** One turn in a thread. Like sendTurn, it only changes the thread once the answer is back. */
export async function sendThreadTurn(thread: Thread, log: readonly LogTurn[], others: Thread[], message: string, opts: TurnOptions) {
  const sentAt = opts.now ?? new Date();
  const today = dayLabel(sentAt);
  const searchable = [...sessionsOf(log), ...threadSessions(others.filter((o) => o.id !== thread.id))];
  // No session is "current" (no `now`), so the whole main chat is searchable; the thread's own turns go word for word instead.
  // Open loops stay quiet here, since a thread stays on its one topic.
  const profile = turnProfile(opts, 0);
  const desk = opts.jobs?.at(thread.id);
  const topics = { marks: opts.topicMarks, settings: opts.topicSettings, now: sentAt.getTime() };
  const { packet, sent, prompt, search, read, registers, resolve } = messagePrompt({ system: threadSystem(thread, today, opts, log), history: searchable, message, profile, embed: opts.embed, jobs: desk?.report().text, mutedRules: opts.mutedRules, offers: opts.offers, loops: { quiet: true }, notes: opts.notes, files: await fileIndex(opts.disk, opts.store), topics });
  // With no current session the packet sends no recent turns; the thread's own go in ahead of the message instead,
  // as role and content only (saved turns carry IDs, times and topics, which the API refuses).
  const own = thread.turns.map(({ role, content }) => ({ role, content }));
  const messages: unknown[] = [...prompt.messages.slice(0, -1), ...own, prompt.messages.at(-1)];
  withAttachments(messages, opts.attachments);
  messages.push(...prompt.prefetch);
  const toolCtx: ToolContext = { history: searchable, profile, store: opts.store, disk: opts.disk, fetch: opts.fetch, embed: opts.embed, notes: opts.notes, search, read, registers, resolve, said: ruleSources(thread.turns, message), jobs: desk };
  const first = [...messages];
  const run = await reviewTurn(await runModel(prompt.system, messages, opts, toolCtx), { rules: packet.rules, message, system: prompt.system, messages: first, opts, toolCtx });
  const { steps } = run;
  const { reply: answer, topics: named } = splitTopics(run.answer);
  if (!thread.title) thread.title = clip((ownWords(message).trim() || message).replace(/\s+/g, " "), 60);
  // Talking again in a wrapped thread reopens it; the next wrap-up writes a new record.
  delete thread.wrap;
  delete thread.after;
  const sentTurn = newTurn("user", message + attachedNote(opts.attachments), sentAt);
  if (named) sentTurn.topics = named;
  const reply = newTurn("assistant", answer, opts.now ?? new Date(), sentTurn.id);
  thread.turns.push(sentTurn, reply);
  desk?.done();
  // The thread keeps trimmed copies; the caller saves the whole records (Files.saveSteps) for GitHub.
  if (steps.length) (thread.steps ??= {})[sentTurn.id] = trimSteps(steps);
  return { answer, packet: sent, steps, message: sentTurn, reply };
}

export const WRAP_PROMPT =
  "Wrap up this side thread for the main chat's record. In two or three plain sentences, say what was decided and what was done here. " +
  "Not a to-do list for the main chat: it's a record. No preamble.";

/** Writes the thread's record. `after` is the main chat's latest message key, so the record shows where things stood. */
export async function wrapUp(thread: Thread, after: string, opts: TurnOptions): Promise<string> {
  const transcript = thread.turns.map((t) => `${t.role === "user" ? "User" : "You"}: ${t.content}`).join("\n\n");
  const messages: unknown[] = [{ role: "user", content: `${transcript}\n\n${WRAP_PROMPT}` }];
  const { answer } = await runModel(threadSystem(thread, dayLabel(opts.now ?? new Date()), opts), messages, opts, { history: [], profile: opts.profile ?? PROFILE }, false);
  thread.wrap = answer.trim();
  thread.after = after;
  return thread.wrap;
}
