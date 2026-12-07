// The packet's register and resolver lookups as tools the model can call. Each one reads this turn's view (packet.ts
// turnView), the same one the packet builder reads, so the tool and the packet can't disagree.

import type { Session, TurnRef } from "./chat.ts";
import { keyOf, label, RECENT_ANSWERS, resolutionLine, resolveIn, ruleLine, type TurnView } from "./packet.ts";
import { parseRef } from "./registers.ts";
import type { LoopState } from "./loops.ts";
import { estimateTokens } from "./text.ts";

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

// shortcut: small fixed caps, picked by eye; tune once a reader run shows how many older items get used.
/** Offers still open from earlier replies, newest first. Nothing takes them up, so a few is enough to show they exist. */
export const EARLIER_OFFERS = 5;
/** Rejected answers and updated facts, newest first. */
export const CORRECTIONS = 5;

const HEADINGS: Record<RegisterKind, string> = {
  rules: "Standing rules from the user, word for word:",
  offers: `Open offers and questions from your latest reply that made any still open, from any day ("go" and "do all that" take these up):`,
  results: "Numbers in your recent replies, newest last ('it' in a calculation reads the last headline):",
  corrections: "Answers the user rejected, and facts they updated, newest first:",
  answers: RECENT_ANSWERS,
};
const EARLIER_HEADING = `Still open from earlier replies, newest first ("go" and "do all that" don't take these up; ask before acting on one):`;
export const REGISTERS_CUT = "(The rest was left out to fit. Ask for one kind at a time.)";

/**
 * The read_registers tool: this turn's registers, as the packet builder holds them. Rules leave out the ones the user
 * turned off; the first offers are the ones the resolver takes up; results and latest answers are scoped the way the
 * packet scopes them. Older offers and corrections are capped, and the whole answer stays under `budget` tokens.
 */
export function readRegisters(view: TurnView, history: Session[], budget: number, kind?: string): string {
  const kinds = REGISTER_KINDS.filter((k) => !kind || k === kind);
  if (!kinds.length) return `No register called "${kind}". Kinds: ${REGISTER_KINDS.join(", ")}.`;
  const { registers, bound, openOffers } = view;
  const turnText = (ref: TurnRef) => history.find((s) => s.id === ref.sessionId)?.turns[ref.turn]?.content ?? "";
  const place = new Map(history.map((s, i) => [s.id, i]));
  const newestFirst = (a: TurnRef, b: TurnRef) => (place.get(b.sessionId) ?? 0) - (place.get(a.sessionId) ?? 0) || b.turn - a.turn;
  const capped = (lines: string[], cap: number) => (lines.length > cap ? [...lines.slice(0, cap), `- ${lines.length - cap} older not shown`] : lines);
  const offer = (l: LoopState) => `- "${l.text}" (${label(history, l.from)}${l.unheard ? ", talked over, never heard" : ""}${bound.includes(l) ? ", newest reply" : ""})`;

  const sections: Record<RegisterKind, () => string[][]> = {
    rules: () => [registers.rules.map((r) => ruleLine(history, r))],
    offers: () => {
      const earlier = openOffers.filter((l) => !bound.some((b) => b.key === l.key));
      return [bound.map(offer), ...(earlier.length ? [[EARLIER_HEADING, ...capped(earlier.map(offer), EARLIER_OFFERS)]] : [])];
    },
    results: () => [
      registers.results.map((r) => {
        const rest = r.numbers.filter((n) => n !== r.headline).slice(0, 4).map((n) => `${n.value} ("${n.sentence}")`);
        const head = r.headline ? `headline ${r.headline.value} ("${r.headline.sentence}")` : "no clear headline";
        return `- ${head}${rest.length ? `; also ${rest.join(", ")}` : ""} (${label(history, r.from)})`;
      }),
    ],
    corrections: () => {
      const items = [
        ...[...registers.rejected].map(parseRef).map((from) => ({
          from,
          line: `- Rejected: your reply "${clip(firstLine(turnText(from)), 160)}" (${label(history, from)}). The user said: "${clip(turnText({ ...from, turn: from.turn + 1 }), 160)}"`,
        })),
        ...[...registers.updates.values()].map((u) => ({
          from: u.from,
          line: `- Updated: "${u.text}" (${label(history, u.from)}) changes "${clip(turnText(u.replaces), 160)}" (${label(history, u.replaces)})`,
        })),
      ].sort((a, b) => newestFirst(a.from, b.from));
      return [capped(items.map((i) => i.line), CORRECTIONS)];
    },
    answers: () => [registers.recentAnswers.map((a) => `- [${keyOf(history, a.from)}] ${a.text}`)],
  };

  // Each kind is its heading and items (or "none"), plus any extra headed block; whole lines in order until the budget.
  const blocks = kinds.map((k) => {
    const [items = [], ...extra] = sections[k]();
    return [[HEADINGS[k], ...(items.length ? items : ["- none"])], ...extra].map((b) => b.join("\n")).join("\n\n");
  });
  const lines = blocks.join("\n\n").split("\n");
  const room = budget - estimateTokens(`\n${REGISTERS_CUT}`);
  let used = 0;
  const kept: string[] = [];
  for (const line of lines) {
    used += estimateTokens(`${line}\n`);
    if (used > room) return [...kept, REGISTERS_CUT].join("\n");
    kept.push(line);
  }
  return kept.join("\n");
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
