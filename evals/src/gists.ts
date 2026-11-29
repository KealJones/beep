// Exchanges (a user turn plus the replies after it) keyed by a hash of their text, so notes a small model wrote offline
// (evals/loop/note-writer.py) attach back to the right user turn as Turn.gist.

import { createHash } from "node:crypto";
import type { Session } from "@beep/core";

export interface Exchange {
  id: string;
  /** The exchange as the note writer reads it: "User: ..." and "Assistant: ..." blocks. */
  text: string;
  /** Index of its first turn in the session. */
  start: number;
}

export function exchangesOf(session: Session): Exchange[] {
  const out: Exchange[] = [];
  let key = "", text = "", start = 0;
  const flush = () => key && out.push({ id: createHash("md5").update(key).digest("hex"), text: text.trim(), start });
  session.turns.forEach((t, i) => {
    if (t.role === "user" && key) (flush(), (key = text = ""), (start = i));
    key += `${t.role}:${t.content}\n`;
    text += `${t.role === "user" ? "User" : "Assistant"}: ${t.content}\n\n`;
  });
  flush();
  return out;
}

/** Sets Turn.gist on each exchange's user turn that has notes. Returns how many exchanges got one. */
export function attachGists(sessions: Session[], notes: Map<string, string>): number {
  let n = 0;
  for (const s of sessions)
    for (const ex of exchangesOf(s)) {
      const turn = s.turns[ex.start]!;
      const gist = notes.get(ex.id);
      if (turn.role === "user" && gist) (turn.gist = gist), n++;
    }
  return n;
}
