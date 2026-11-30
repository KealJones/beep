// Notes the model saved with the remember tool. The tool call in a turn's record is the note, so notes live in the
// chat's own history (this browser's packets, the GitHub repo's turn files) with nothing new to keep in step. What
// the user removed is a mark beside them, synced as one file, so a note removed on one device stays removed on all.
// No DOM here, so it tests in Node.

import { REMEMBER_TOOL, rememberNote, type Note } from "@beep/core";
import type { Step } from "./chat.ts";
import type { Packets } from "./github.ts";
import { threadSessionId, type Thread } from "./threads.ts";

/** A remembered note with the key its marks use. */
export interface SavedNote extends Note {
  key: string;
}

/** Note key → whether it's removed, and when that was last set (the latest setting wins on a merge). */
export type NoteMarks = Record<string, { removed: boolean; at: number }>;

/** The file the marks go to in the GitHub repo. */
export const MARKS_FILE = "note-marks.json";

const noteKey = (n: Note) => `${n.from.sessionId}#${n.from.turn}|${n.topic}|${n.value}`;

/** The notes a turn's tool calls saved, tied to its user turn. Failed calls saved nothing. */
export function notesFromSteps(steps: readonly Step[] | undefined, sessionId: string, turn: number, date: string): SavedNote[] {
  return (steps ?? []).flatMap((s) => {
    if (s.tool !== REMEMBER_TOOL.name || s.isError || !s.input) return [];
    const note = rememberNote(s.input, { sessionId, turn }, date);
    return note ? [{ ...note, key: noteKey(note) }] : [];
  });
}

/**
 * Every remembered note in the main chat and the side threads, oldest first, removed ones left out. A thread's notes
 * carry the session id its turns get in the main chat's search (threadSessionId).
 */
export function rememberedNotes(packets: Packets, threads: Thread[], marks: NoteMarks = {}): SavedNote[] {
  const main = Object.entries(packets).flatMap(([key, p]) => {
    const at = key.lastIndexOf("#");
    const day = key.slice(0, at);
    return notesFromSteps(p.steps, day, Number(key.slice(at + 1)), day);
  });
  const side = threads.flatMap((t) => Object.entries(t.steps ?? {}).flatMap(([i, steps]) => notesFromSteps(steps, threadSessionId(t), Number(i), t.day)));
  const order = (n: SavedNote) => `${n.date ?? ""}|${String(n.from.turn).padStart(6, "0")}`;
  return [...main, ...side].filter((n) => !marks[n.key]?.removed).sort((a, b) => order(a).localeCompare(order(b)));
}

/** Two sets of marks as one: per note, the setting made last. */
export function mergeMarks(into: NoteMarks, from: NoteMarks): NoteMarks {
  for (const [key, mark] of Object.entries(from ?? {})) {
    if (typeof mark?.removed !== "boolean" || typeof mark.at !== "number") continue;
    if (!into[key] || into[key]!.at < mark.at) into[key] = { removed: mark.removed, at: mark.at };
  }
  return into;
}
