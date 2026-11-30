// Picks the real chats worth replaying for the compaction eval, out of whole exports, and writes each as its own
// fixture. A chat is picked when you said it lost context ("did this chat get compacted?"), or when it grew past the
// context window, so it must have been compacted. Free, no model calls.
//
//   node --experimental-strip-types evals/loop/pick-chats.ts evals/data/exports/*.json [--window 200000] [--out evals/data/picked]
//
// Each fixture keeps the chat whole plus why it was picked and the turn where the window first filled (`compactedAt`),
// so an eval can replay up to there and ask about what came before. evals/data/ is git-ignored: these are real chats.

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { estimateTokens } from "@beep/core";
import { readExports, type ExportChat } from "../src/exports.ts";

/** You noticing context loss, in your own words. Talk about compaction as a topic doesn't count. */
// Kept narrow on purpose: "ran out of context" and "you forgot the …" mostly describe some other model or a plain
// mistake, and "look through our past chats" asks for recall across chats, which is the miner's job (failure kind).
export const NOTICED =
  /\b(?:did (?:this|the) (?:chat|thread|convo|conversation) (?:get )?compact\w*|(?:this|the) (?:chat|thread) (?:got|just got|was) compacted|why i hate compaction|you lost (?:the )?context|you forgot (?:what we|everything|that we))\b/i;

export interface Picked extends ExportChat {
  why: string[];
  /** User turns that say context was lost, by index into turns. */
  noticed: number[];
  /** Index of the first turn whose context, counted from the start, passed the window. */
  compactedAt?: number;
  tokens: number;
}

export function pick(chats: ExportChat[], window: number): Picked[] {
  const out: Picked[] = [];
  for (const chat of chats) {
    const sizes = chat.contextTokens ?? chat.turns.map((t) => estimateTokens(t.content));
    let sum = 0;
    const compactedAt = sizes.findIndex((n) => (sum += n) > window);
    const tokens = sizes.reduce((a, b) => a + b, 0);
    const noticed = chat.turns.flatMap((t, i) => (t.role === "user" && NOTICED.test(t.content) ? [i] : []));
    const why = [...(noticed.length ? ["you noticed context loss"] : []), ...(compactedAt >= 0 ? [`passed ${Math.round(window / 1000)}K tokens`] : [])];
    if (why.length) out.push({ ...chat, why, noticed, compactedAt: compactedAt >= 0 ? compactedAt : undefined, tokens });
  }
  return out.sort((a, b) => b.noticed.length - a.noticed.length || b.tokens - a.tokens);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { window: { type: "string", default: "200000" }, out: { type: "string", default: "evals/data/picked" } } });
  if (!positionals.length) {
    console.error("usage: pick-chats.ts export.json... [--window tokens] [--out dir]");
    process.exit(1);
  }
  const { chats, skipped } = readExports(positionals);
  const picked = pick(chats, Number(values.window));
  mkdirSync(values.out!, { recursive: true });
  for (const p of picked) writeFileSync(join(values.out!, `${p.source}-${p.id}.json`), JSON.stringify(p));
  console.log(`${chats.length} chats read, ${picked.length} picked → ${values.out}${skipped.length ? ` (not chats, skipped: ${skipped.length} files)` : ""}`);
  console.log("| Source | Title | Started | Turns | Tokens | Window filled at turn | Why |\n| --- | --- | --- | --- | --- | --- | --- |");
  for (const p of picked) console.log(`| ${p.source} | ${p.title || "(untitled)"} | ${p.created.slice(0, 10)} | ${p.turns.length} | ${p.tokens.toLocaleString()} | ${p.compactedAt ?? "-"} | ${p.why.join(", ")} |`);
}
