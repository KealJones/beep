// The time-aware fallback: a message that names a time ("yesterday", "this morning", "2 hours ago") and whose words
// match nothing in past chats gets a digest of that stretch instead, built from the turns' times with no model calls.

import type { Session } from "./chat.ts";
import { passageKey } from "./packet.ts";
import { estimateTokens } from "./text.ts";

/** A stretch of time a message names, in local time. */
export interface TimeWindow {
  start: number;
  end: number;
  /** How the message named it, for the packet's line. */
  label: string;
}

const DAY = 86_400_000;
const HOUR = 3_600_000;
const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
const COUNT: Record<string, number> = { a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, few: 3, couple: 2, "couple of": 2 };

/** The stretch of time `message` names, if it names one, as of `now`. */
export function timeWindow(message: string, now: Date): TimeWindow | undefined {
  const m = message.toLowerCase();
  const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const at = (day: number, hour: number) => new Date(now.getFullYear(), now.getMonth(), now.getDate() + day, hour).getTime();
  const upTo = (start: number, end: number, label: string): TimeWindow | undefined => (start < now.getTime() ? { start, end: Math.min(end, now.getTime()), label } : undefined);
  if (/\blast night\b/.test(m)) return upTo(at(-1, 18), at(0, 5), "last night");
  if (/\byesterday\b/.test(m)) return upTo(at(-1, 0), midnight, "yesterday");
  if (/\bthis morning\b/.test(m)) return upTo(midnight, at(0, 12), "this morning");
  if (/\bthis afternoon\b/.test(m)) return upTo(at(0, 12), at(0, 18), "this afternoon");
  if (/\b(?:this evening|tonight)\b/.test(m)) return upTo(at(0, 18), at(1, 0), "this evening");
  if (/\b(?:earlier today|today)\b/.test(m)) return upTo(midnight, now.getTime(), "earlier today");
  if (/\blast week\b/.test(m)) return upTo(at(-7, 0), midnight, "in the last week");
  const ago = m.match(/\b(\d+|an?|one|two|three|four|five|few|couple(?: of)?)\s+(hours?|hrs?|minutes?|mins?)\s+ago\b/);
  if (ago) {
    const n = Number(ago[1]) || COUNT[ago[1]!] || 1;
    const unit = ago[2]!.startsWith("h") ? HOUR : 60_000;
    const center = now.getTime() - n * unit;
    const spread = unit === HOUR ? HOUR : Math.max(15 * 60_000, (n * unit) / 2);
    return upTo(center - spread, center + spread, ago[0]);
  }
  const day = m.match(/\b(?:on |last )?(sunday|monday|tuesday|wednesday|thursday|friday|saturday)\b/);
  if (day) {
    // The latest one before today.
    const back = (now.getDay() - WEEKDAYS.indexOf(day[1]!) + 7) % 7 || 7;
    return upTo(at(-back, 0), at(-back + 1, 0), `on ${day[1]![0]!.toUpperCase()}${day[1]!.slice(1)}`);
  }
  return undefined;
}

/** Said above the digest. */
export const DIGEST = (label: string) =>
  `Nothing in past chats matched the message's words, so here's what you did ${label}, oldest first (search_history around an ID reads it word for word):`;

/**
 * What happened in `window`: each reply written then, with the message it answered, both cut short and the reply's
 * turn ID, oldest first, within `budget` tokens. A digest that doesn't fit says how many were left out and where to
 * read on. Turns without times can't be placed, so they're never in it. Empty when nothing happened then.
 */
export function timeDigest(history: readonly Session[], window: TimeWindow, budget: number): string[] {
  const clip = (s: string, n: number) => {
    const line = s.replace(/\s+/g, " ").trim();
    return line.length > n ? `${line.slice(0, n - 1)}…` : line;
  };
  const items = history
    .flatMap((s) =>
      s.turns.flatMap((t, i) => {
        const ms = t.at ? Date.parse(t.at) : NaN;
        if (t.role !== "assistant" || !(ms >= window.start && ms < window.end)) return [];
        const asked = s.turns[i - 1]?.role === "user" ? s.turns[i - 1]!.content : undefined;
        const time = new Date(ms);
        const hhmm = `${String(time.getHours()).padStart(2, "0")}:${String(time.getMinutes()).padStart(2, "0")}`;
        const key = passageKey(s.id, i, t);
        return [{ ms, line: `- ${hhmm} [${key}] ${asked ? `"${clip(asked, 100)}" → ` : ""}"${clip(t.content.split("\n")[0] ?? "", 120)}"`, key }];
      }),
    )
    .sort((a, b) => a.ms - b.ms);
  if (!items.length) return [];
  const head = ["", DIGEST(window.label)];
  const lines: string[] = [];
  for (const [n, it] of items.entries()) {
    const rest = items.length - n - 1;
    const more = rest ? `- …and ${rest} more (search_history from "${items[n + 1]!.key}" reads on)` : "";
    if (estimateTokens([...head, ...lines, it.line, more].join("\n")) > budget) {
      const left = items.length - n;
      lines.push(`- …and ${left} more (search_history from "${it.key}" reads on)`);
      break;
    }
    lines.push(it.line);
  }
  return estimateTokens([...head, ...lines].join("\n")) <= budget && lines.length ? [...head, ...lines] : [];
}
