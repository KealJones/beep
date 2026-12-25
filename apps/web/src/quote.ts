// Replying to parts of a message: each picked passage with what was said about it, as the markdown the message is sent
// as (a > quote, then the note), and back again. No DOM, so it tests in Node.

export interface Part {
  quote: string;
  note: string;
}

/** The longest passage kept: enough to point at, without sending a long reply back whole. */
const MAX = 1500;

/** A selection as a quote: no blank lines at the ends or in a row, cut if it's long. */
export function tidy(text: string): string {
  const clean = text.replace(/\r/g, "").replace(/[ \t]+$/gm, "").replace(/\n{3,}/g, "\n\n").trim();
  return clean.length > MAX ? `${clean.slice(0, MAX).replace(/[\ud800-\udbff]$/, "").trimEnd()}…` : clean;
}

/** The message: each quote with its note under it, then the rest. */
export const compose = (parts: readonly Part[], rest: string): string =>
  [...parts.flatMap((p) => [p.quote.replace(/^/gm, "> ").replace(/^> $/gm, ">"), p.note.trim()]), rest.trim()].filter(Boolean).join("\n\n");

/** A composed message taken apart again, for one that goes back in the box. What follows the last quote is its note. */
export function takeApart(message: string): { parts: Part[]; rest: string } {
  if (!message.startsWith(">")) return { parts: [], rest: message }; // someone's own quoting, further down, stays as it is
  const parts: Part[] = [];
  let quoting = false;
  for (const line of message.split("\n")) {
    const quoted = /^> ?(.*)$/.exec(line)?.[1];
    if (quoted !== undefined) {
      if (quoting) parts.at(-1)!.quote += `\n${quoted}`;
      else parts.push({ quote: quoted, note: "" });
    } else parts.at(-1)!.note += `${line}\n`;
    quoting = quoted !== undefined;
  }
  const trimmed = parts.map((p) => ({ quote: p.quote, note: p.note.trim() }));
  // Only one compose made: a typed message can start with ">" too (">5 of these is too many").
  return compose(trimmed, "") === message ? { parts: trimmed, rest: "" } : { parts: [], rest: message };
}
