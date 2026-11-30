// The reviewer gate (docs/architecture.md, "Filling gaps mid-turn"): before a reply is shown, a cheaper model reads the
// pinned rules, the user's message and the draft, and answers one question: does the draft break a standing rule or
// miss something the user asked for? On a yes, the main model gets one revision pass with the reviewer's note.
// Only the request and the reading of the verdict live here; each front end sends it through its own client.

export const REVIEW_MODEL = "claude-haiku-5-5";
/** Output cap for the verdict: "OK", or "FIX:" and a sentence or two. */
export const REVIEW_TOKENS = 400;

export const REVIEW_SYSTEM =
  "You check a chat assistant's draft reply before the user sees it. You get the user's standing rules, their message and the draft. " +
  "Answer one question: does the draft break a standing rule, or miss something the user asked for? Judge only those two things, not style or facts you can't check. " +
  "Reply with exactly OK if neither, or FIX: and one or two sentences naming what's broken or missing.";

export interface ReviewInput {
  /** The standing rules the packet pinned this turn, word for word. */
  rules: string[];
  message: string;
  draft: string;
}

/** The reviewer's call as a Messages API request body. */
export function reviewRequest({ rules, message, draft }: ReviewInput) {
  const listed = rules.length ? rules.map((r) => `- "${r}"`).join("\n") : "(none)";
  return {
    model: REVIEW_MODEL,
    max_tokens: REVIEW_TOKENS,
    system: REVIEW_SYSTEM,
    messages: [{ role: "user" as const, content: `<rules>\n${listed}\n</rules>\n\n<message>\n${message}\n</message>\n\n<draft>\n${draft}\n</draft>` }],
  };
}

/**
 * The reviewer's note when it flags the draft, else undefined. Only a verdict that starts with FIX counts, so a garbled
 * or empty one never costs a revision.
 */
export function reviewNote(verdict: string): string | undefined {
  const fix = verdict.trim().match(/^[*_`]*fix\b[*_`\s:\-–]*([\s\S]*)$/i);
  if (!fix) return undefined;
  return fix[1]!.trim() || "it flagged the reply without saying why.";
}

/** What the main model is told for its one revision pass. */
export const REVISE_NOTE = (note: string) =>
  `Before the user saw that reply, a reviewer flagged it: ${note}\n\nWrite the reply again with that fixed. The user sees only the new reply, so make it complete. If the reviewer is wrong, send the same reply again.`;
