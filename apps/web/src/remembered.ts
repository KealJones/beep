// Notes the model saved with the remember tool. The tool call in a turn's record is the note, so notes live in the
// chat's own history (this browser's packets, the GitHub repo's turn files) with nothing new to keep in step. What
// the user removed is a mark beside them, synced as one file, so a note removed on one device stays removed on all.
// No DOM here, so it tests in Node.

import { REMEMBER_TOOL, rememberNote, sessionsOf, type LogTurn, type Note } from "@beep/core";
import type { Step } from "./chat.ts";
import type { Packets } from "./github.ts";
import { threadSessionId, type Thread } from "./threads.ts";

/** A remembered note with the key its marks use. */
export interface SavedNote extends Note {
  key: string;
  /** The ID of the message whose reply saved it. */
  id: string;
  /** The side thread it was saved in, if any; its turns have no row in the main chat. */
  thread?: string;
}

/** Note key → whether it's removed, the value it was edited to if it was, and when that was last set (the latest wins on a merge). */
export type NoteMarks = Record<string, { removed: boolean; at: number; value?: string }>;

/** Notes with their edits applied and the removed ones left out. */
const marked = <N extends SavedNote>(notes: N[], marks: NoteMarks): N[] =>
  notes.filter((n) => !marks[n.key]?.removed).map((n) => (marks[n.key]?.value ? { ...n, value: marks[n.key]!.value! } : n));

/** The file the marks go to in the GitHub repo. */
export const MARKS_FILE = "note-marks.json";

/** A note's key: its message's turn ID (`<day>#<index>` before the turn log; rekeyMarks moves those), topic and value. */
const noteKey = (id: string, n: Note) => `${id}|${n.topic}|${n.value}`;

/** The notes a turn's tool calls saved, tied to its user turn (`id`, at `turn` of `sessionId`). Failed calls saved nothing. */
export function notesFromSteps(steps: readonly Step[] | undefined, id: string, sessionId: string, turn: number, date: string): SavedNote[] {
  return (steps ?? []).flatMap((s) => {
    if (s.tool !== REMEMBER_TOOL.name || s.isError || !s.input) return [];
    const note = rememberNote(s.input, { sessionId, turn }, date);
    return note ? [{ ...note, key: noteKey(id, note), id }] : [];
  });
}

/** Marks saved under old `<day>#<index>|…` keys, moved to their turn IDs, in place. A mark already under the ID wins. */
export function rekeyMarks(log: readonly LogTurn[], marks: NoteMarks) {
  const ids = new Map(log.flatMap((t) => (t.legacy ? [[t.legacy, t.id] as const] : [])));
  for (const key of Object.keys(marks)) {
    const at = key.indexOf("|");
    const id = at > 0 ? ids.get(key.slice(0, at)) : undefined;
    if (!id) continue;
    marks[id + key.slice(at)] ??= marks[key]!;
    delete marks[key];
  }
}

/**
 * Every remembered note in the main chat (`log`, with its packets by turn ID) and the side threads, oldest first,
 * removed ones left out. A thread's notes carry the session id its turns get in the main chat's search (threadSessionId).
 */
export function rememberedNotes(log: readonly LogTurn[], packets: Packets, threads: Thread[], marks: NoteMarks = {}): SavedNote[] {
  const main = sessionsOf(log).flatMap((s) => s.turns.flatMap((t, i) => (t.id && packets[t.id] ? notesFromSteps(packets[t.id]!.steps, t.id, s.id, i, s.date ?? s.id) : [])));
  const side = threads.flatMap((t) =>
    t.turns.flatMap((turn, i) => (t.steps?.[turn.id] ? notesFromSteps(t.steps[turn.id], turn.id, threadSessionId(t), i, t.day).map((n) => ({ ...n, thread: t.id })) : [])),
  );
  // Turn IDs sort in the order they were written.
  return marked([...main, ...side], marks).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/**
 * The marks file to upload, or nothing. Only after a pull that ran: the file goes up whole, so sending it without the
 * repo's marks merged in first would write over another device's.
 */
export function marksUpload(marks: NoteMarks, lastSent: string | null, pulled: boolean): string | undefined {
  const json = JSON.stringify(marks);
  return pulled && json !== "{}" && json !== lastSent ? json : undefined;
}

/** Two sets of marks as one: per note, the setting made last. */
export function mergeMarks(into: NoteMarks, from: NoteMarks): NoteMarks {
  for (const [key, mark] of Object.entries(from ?? {})) {
    if (typeof mark?.removed !== "boolean" || typeof mark.at !== "number") continue;
    if (!into[key] || into[key]!.at < mark.at) into[key] = { removed: mark.removed, at: mark.at, ...(typeof mark.value === "string" && mark.value ? { value: mark.value } : {}) };
  }
  return into;
}

/**
 * What the look-back (core's lookback.ts) has done: the sessions it read, by ID, the notes and rules it saved, and how
 * far the live pass has read the session still going (`readTo`, its first unread turn).
 */
export interface LookBack {
  done: string[];
  notes: Note[];
  live?: { session: string; readTo: number };
}

/** The file it goes to in the GitHub repo, so every device knows what's been read and keeps the same notes. */
export const LOOK_BACK_FILE = "look-back.json";

/** The look-back's notes as saved notes, so the notes list shows them and a removal mark holds. Keyed by their session. */
export const lookBackSaved = (lb: LookBack, marks: NoteMarks = {}): SavedNote[] =>
  marked(lb.notes.map((n) => ({ ...n, key: noteKey(n.from.sessionId, n), id: n.from.sessionId })), marks);

/** Two look-backs as one, in place: every session either read, and every note either saved, once. Bad input is ignored. */
export function mergeLookBack(into: LookBack, from: unknown): LookBack {
  const other = from as Partial<LookBack> | null;
  for (const id of Array.isArray(other?.done) ? other.done : []) if (typeof id === "string" && !into.done.includes(id)) into.done.push(id);
  const live = other?.live;
  if (typeof live?.session === "string" && typeof live.readTo === "number" && (!into.live || (into.live.session === live.session && into.live.readTo < live.readTo))) into.live = { session: live.session, readTo: live.readTo };
  const keys = new Set(into.notes.map((n) => noteKey(n.from.sessionId, n)));
  for (const n of Array.isArray(other?.notes) ? other.notes : []) {
    if (typeof n?.topic !== "string" || typeof n.value !== "string" || typeof n.from?.sessionId !== "string") continue;
    const key = noteKey(n.from.sessionId, n);
    if (!keys.has(key)) keys.add(key), into.notes.push(n);
  }
  return into;
}
