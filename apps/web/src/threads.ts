// Side threads: a conversation branched off one message of the main chat. No DOM, so it tests in Node.
//
// A thread's model sees the message it hangs off, a packet searched from the main chat (and other threads), and the
// thread's own turns word for word. It has the same tools as the main chat, so it acts on what's decided there.
// "Wrap up" writes a short record of what was decided and done, which shows in the main chat and joins its packets.
// Threads never wrapped up are listed in every main-chat packet as loose ends.

import { messagePrompt, ruleSources, splitTopics, systemPrompt, type Session, type Turn } from "@beep/core";
import { ATTACHED, attachedNote, dayLabel, PROFILE, providerNotes, reviewTurn, runModel, trimSteps, turnProfile, turnTools, withAttachments, type TurnOptions, type Step } from "./chat.ts";
import { fileIndex, type ToolContext } from "./tools.ts";

export interface Thread {
  id: string;
  /** Key of the main-chat message it hangs off, like "2026/11/27 (Fri)#4". */
  parent: string;
  parentRole: "user" | "assistant";
  parentText: string;
  title: string;
  /** The day it started, as a session id. */
  day: string;
  turns: Turn[];
  /** Tool calls behind each answer, by the index of its user turn. */
  steps?: Record<number, Step[]>;
  /** The wrap-up record, once wrapped. */
  wrap?: string;
  /** Key of the main-chat message the record shows after (the latest one when it was wrapped). */
  after?: string;
}

const clip = (text: string, n: number) => (text.length > n ? `${text.slice(0, n - 1).trimEnd()}…` : text);

/** A main-chat message's markdown source by its key, without the attached-files note: what Copy and "Branch from here" use. */
export function turnText(history: Session[], key: string): string | undefined {
  const at = key.lastIndexOf("#");
  return history.find((s) => s.id === key.slice(0, at))?.turns[Number(key.slice(at + 1))]?.content.replace(ATTACHED, "");
}

export function newThread(parent: string, parentRole: Thread["parentRole"], parentText: string, now = new Date()): Thread {
  return { id: `t${now.getTime().toString(36)}`, parent, parentRole, parentText, title: "", day: dayLabel(now), turns: [] };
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
      turns: [...t.turns, ...(t.wrap ? [{ role: "assistant" as const, content: `Wrap-up: ${t.wrap}` }] : [])],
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
function forkContext(t: Thread, history: Session[]): string {
  const at = t.parent.lastIndexOf("#");
  const turns = history.find((s) => s.id === t.parent.slice(0, at))?.turns ?? [];
  const before = turns.slice(Math.max(0, Number(t.parent.slice(at + 1)) - 4), Number(t.parent.slice(at + 1)));
  return before.length ? `Just before it in the main chat:\n${before.map((x) => `${x.role}: ${clip(x.content.replace(/\s+/g, " "), 300)}`).join("\n")}\n` : "";
}

const threadSystem = (t: Thread, today: string, opts: Pick<TurnOptions, "model" | "provider">, history: Session[] = []) =>
  systemPrompt({
    tools: turnTools(opts),
    today,
    notes: [
      ...providerNotes(opts),
      "This is a side thread the user branched off one message in the main chat, to talk about it on its own. " +
        forkContext(t, history) +
        `That message (${t.parentRole === "user" ? "theirs" : "yours"}):\n"""\n${t.parentText}\n"""\n` +
        "Stay on it. Use your tools here to act on what you two decide. When the user wraps up, a short record of this thread goes back to the main chat.",
    ],
  });

/** One turn in a thread. Like sendTurn, it only changes the thread once the answer is back. */
export async function sendThreadTurn(thread: Thread, history: Session[], others: Thread[], message: string, opts: TurnOptions) {
  const today = dayLabel(opts.now ?? new Date());
  const searchable = [...history, ...threadSessions(others.filter((o) => o.id !== thread.id))];
  // No session is "current", so the whole main chat is searchable; the thread's own turns go word for word instead.
  // Open loops stay quiet here, since a thread stays on its one topic.
  const profile = turnProfile(opts, 0);
  const desk = opts.jobs?.at(thread.id);
  const topics = { marks: opts.topicMarks, settings: opts.topicSettings, now: (opts.now ?? new Date()).getTime() };
  const { packet, sent, prompt, search, registers, resolve } = messagePrompt({ system: threadSystem(thread, today, opts, history), history: searchable, message, profile, embed: opts.embed, jobs: desk?.report().text, mutedRules: opts.mutedRules, loops: { ...opts.loops, quiet: true }, notes: opts.notes, files: await fileIndex(opts.disk, opts.store), topics });
  // With no current session the packet sends no recent turns; the thread's own go in ahead of the message instead,
  // as role and content only (saved turns carry topics, which the API refuses).
  const own = thread.turns.map(({ role, content }) => ({ role, content }));
  const messages: unknown[] = [...prompt.messages.slice(0, -1), ...own, prompt.messages.at(-1)];
  withAttachments(messages, opts.attachments);
  messages.push(...prompt.prefetch);
  const toolCtx: ToolContext = { history: searchable, profile, store: opts.store, disk: opts.disk, fetch: opts.fetch, embed: opts.embed, notes: opts.notes, search, registers, resolve, said: ruleSources(thread.turns, message), jobs: desk };
  const first = [...messages];
  const run = await reviewTurn(await runModel(prompt.system, messages, opts, toolCtx), { rules: packet.rules, message, system: prompt.system, messages: first, opts, toolCtx });
  const { steps } = run;
  const { reply: answer, topics: named } = splitTopics(run.answer);
  if (!thread.title) thread.title = clip(message.replace(/\s+/g, " "), 60);
  // Talking again in a wrapped thread reopens it; the next wrap-up writes a new record.
  delete thread.wrap;
  delete thread.after;
  // The turn keeps its own day, so its topics count from when it was said, not from when the thread started.
  thread.turns.push({ role: "user", content: message + attachedNote(opts.attachments), date: today, ...(named && { topics: named }) }, { role: "assistant", content: answer });
  desk?.done();
  // The thread keeps trimmed copies; the caller saves the whole records (Files.saveSteps) for GitHub.
  if (steps.length) (thread.steps ??= {})[thread.turns.length - 2] = trimSteps(steps);
  return { answer, packet: sent, steps };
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
