// The minimal chat shape the packet builder reads. The web chat stores a turn log (log.ts) and derives these
// sessions from it with sessionsOf; the evals load benchmark sessions straight into this shape.

export interface Turn {
  role: "user" | "assistant";
  content: string;
  /** The turn's permanent ID, when it came from the turn log. */
  id?: string;
  /** When it was written (ISO 8601), when the source knows. Only a session with times can be the current one. */
  at?: string;
}

export interface Session {
  id: string;
  /** When the session happened, as the source wrote it. Shown to the model next to retrieved history. */
  date?: string;
  turns: Turn[];
}

/** A stable pointer to one turn. */
export interface TurnRef {
  sessionId: string;
  turn: number;
}
