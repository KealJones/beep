// The minimal chat shape the packet builder reads. The web chat stores a turn log (log.ts) and derives these
// sessions from it with sessionsOf; the evals load benchmark sessions straight into this shape.

import type { OfferCall } from "./loops.ts";

export interface Turn {
  role: "user" | "assistant";
  content: string;
  /** The turn's permanent ID, when it came from the turn log. */
  id?: string;
  /** When it was written (ISO 8601), when the source knows. Only a session with times can be the current one. */
  at?: string;
  /** On a user turn: what the reply model said it was about, as `area / thread` names (topics.ts). */
  topics?: string[];
  /** On a reply: its offers tool calls, which the offers ledger reads (loops.ts). */
  offers?: OfferCall[];
  /** The turn's own day, like "2026/11/30 (Mon)", where its session's date doesn't say: side-thread turns carry it. */
  date?: string;
}

export interface Session {
  id: string;
  /** When the session happened, as the source wrote it. Shown to the model next to retrieved history. */
  date?: string;
  turns: Turn[];
  /** A side thread branched off the main chat. Searchable, but the open-loop lifecycle (loops.ts) leaves it out. */
  sideThread?: boolean;
}

/** A stable pointer to one turn. */
export interface TurnRef {
  sessionId: string;
  turn: number;
}
