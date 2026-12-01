// The minimal chat shape the packet builder reads.
// This is not the append-only log format: that gets designed and reviewed by hand before code depends on it.
// Any log can be turned into this shape, so the builder doesn't care where history lives.

export interface Turn {
  role: "user" | "assistant";
  content: string;
  /** On a user turn: what the reply model said it was about, as `area / thread` names (topics.ts). */
  topics?: string[];
  /** The turn's own day, like "2026/11/30 (Mon)", where its session's date doesn't say: side-thread turns carry it. */
  date?: string;
  /** On a user turn: said on a voice call, so `content` is speech recognition's text with misheard-word hints (voice.ts). */
  voice?: boolean;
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
