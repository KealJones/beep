// The packet's register and resolver lookups as tools the model can call. Each one reads this turn's view (packet.ts
// turnView), the same one the packet builder reads, so the tool and the packet can't disagree.

import type { Session, TurnRef } from "./chat.ts";
import { label, RECENT_ANSWERS, resolutionLine, resolveIn, ruleLine, type TurnView } from "./packet.ts";
import { parseRef } from "./registers.ts";

export const REGISTER_KINDS = ["rules", "offers", "results", "corrections", "answers"] as const;
export type RegisterKind = (typeof REGISTER_KINDS)[number];

/** The registers tool's definition, the same in every entry point; readRegisters runs it. */
export const REGISTERS_TOOL = {
  name: "read_registers",
  description:
    "Read what the chat keeps track of: the user's standing rules, offers and questions of yours still open (with when you made them), the numbers in your recent replies, answers the user rejected and facts they updated, and your latest answers. Leave out kind to get all of it.",
  input_schema: {
    type: "object" as const,
    properties: { kind: { type: "string", enum: [...REGISTER_KINDS], description: "Only this register" } },
  },
};

/** The resolve tool's definition, the same in every entry point; resolveReference runs it. */
export const RESOLVE_TOOL = {
  name: "resolve_reference",
  description:
    'See how a follow-up like "go", "do all that", "it" or "the second one" reads in this chat: what it points at and why, or that it\'s unclear. Defaults to the user\'s current message.',
  input_schema: {
    type: "object" as const,
    properties: { message: { type: "string", description: "The words to resolve; leave out for the current message" } },
  },
};

const HEADINGS: Record<RegisterKind, string> = {
  rules: "Standing rules from the user, word for word:",
  offers: "Offers and questions you made that the user hasn't taken up or turned down, oldest first:",
  results: "Numbers in your recent replies, newest last ('it' in a calculation reads the last headline):",
  corrections: "Answers the user rejected, and facts they updated:",
  answers: RECENT_ANSWERS,
};

/**
 * The read_registers tool: this turn's registers, as the packet builder holds them. Rules leave out the ones the user
 * turned off, results and latest answers are scoped the way the packet scopes them, and offers list every one still open.
 */
export function readRegisters(view: TurnView, history: Session[], kind?: string): string {
  const kinds = REGISTER_KINDS.filter((k) => !kind || k === kind);
  if (!kinds.length) return `No register called "${kind}". Kinds: ${REGISTER_KINDS.join(", ")}.`;
  const { registers } = view;
  const turnText = (ref: TurnRef) => history.find((s) => s.id === ref.sessionId)?.turns[ref.turn]?.content ?? "";
  const lines: Record<RegisterKind, () => string[]> = {
    rules: () => registers.rules.map((r) => ruleLine(history, r)),
    offers: () => registers.openLoops.map((l) => `- "${l.text}" (${label(history, l.from)}${l.unheard ? ", talked over, never heard" : ""})`),
    results: () =>
      registers.results.map((r) => {
        const rest = r.numbers.filter((n) => n !== r.headline).slice(0, 4).map((n) => `${n.value} ("${n.sentence}")`);
        const head = r.headline ? `headline ${r.headline.value} ("${r.headline.sentence}")` : "no clear headline";
        return `- ${head}${rest.length ? `; also ${rest.join(", ")}` : ""} (${label(history, r.from)})`;
      }),
    corrections: () => [
      ...[...registers.rejected].map(parseRef).map((from) => {
        const reply = turnText({ ...from, turn: from.turn + 1 });
        return `- Rejected: your reply "${clip(firstLine(turnText(from)), 160)}" (${label(history, from)}). The user said: "${clip(reply, 160)}"`;
      }),
      ...[...registers.updates.values()].map((u) => `- Updated: "${u.text}" (${label(history, u.from)}) changes "${clip(turnText(u.replaces), 160)}" (${label(history, u.replaces)})`),
    ],
    answers: () => registers.recentAnswers.map((a) => `- ${a.text}`),
  };
  return kinds
    .map((k) => {
      const items = lines[k]();
      return [HEADINGS[k], ...(items.length ? items : ["- none"])].join("\n");
    })
    .join("\n\n");
}

/** The resolve_reference tool: what the packet's resolver makes of a message this turn, and why. */
export function resolveReference(view: TurnView, message: string): string {
  const resolution = resolveIn(view, message);
  const line = resolutionLine(resolution);
  if (!line) return `Nothing to resolve: "${clip(message, 160)}" doesn't lean on an offer, an earlier number or a list.`;
  return resolution.query === message ? line : `${line}\nSearch query: "${clip(resolution.query, 300)}"`;
}

const firstLine = (text: string) => text.trim().split("\n")[0] ?? "";
const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n - 3) + "..." : s);
