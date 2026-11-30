// Filling gaps mid-turn: the recall tool and the reviewer gate's prompt (docs/architecture.md).
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  compareCost,
  costOf,
  HISTORY_NOTICE,
  MAX_GAPS,
  MINUTE,
  messagePrompt,
  PROFILES,
  recall,
  RECALL_HINT,
  RECALL_TOOL,
  REVIEW_MODEL,
  reviewNote,
  reviewRequest,
  REVISE_NOTE,
  searchHistory,
  type Session,
} from "../src/index.ts";

const history: Session[] = [
  { id: "2026/01/02", date: "2026/01/02", turns: [{ role: "user", content: "My landlord Bob fixed the boiler." }, { role: "assistant", content: "Good to hear." }] },
  { id: "2026/01/05", date: "2026/01/05", turns: [{ role: "user", content: "The dentist moved my cleaning to March 3rd." }, { role: "assistant", content: "Noted." }] },
];
const profile = { ...PROFILES.claude, embedSim: undefined };

test("recall searches each gap with the turn's own search and groups the results by gap", () => {
  const { search } = messagePrompt({ system: "S", history, message: "What's coming up?", profile });
  const out = recall(search, ["who fixed the boiler", "  when is the dentist cleaning "]);
  assert.equal(out, `Gap: who fixed the boiler\n${search("who fixed the boiler")}\n\nGap: when is the dentist cleaning\n${search("when is the dentist cleaning")}`);
  assert.match(out, /Gap: who fixed the boiler\n[\s\S]*Bob[\s\S]*Gap: when is the dentist cleaning\n[\s\S]*March 3rd/);
  // Each gap's text is exactly what search_history returns for it.
  assert.ok(out.includes(searchHistory(history, "who fixed the boiler", profile)));
});

test("recall takes a lone string, refuses an empty list, and names the gaps past its cap", () => {
  const echo = (q: string) => `found ${q}`;
  assert.equal(recall(echo, "the boiler"), "Gap: the boiler\nfound the boiler");
  assert.match(recall(echo, []), /^No gaps given/);
  assert.match(recall(echo, ["", 3, null]), /^No gaps given/);
  const many = Array.from({ length: MAX_GAPS + 2 }, (_, i) => `g${i}`);
  const out = recall(echo, many);
  assert.equal(out.match(/^Gap: /gm)?.length, MAX_GAPS);
  assert.match(out, new RegExp(`Not searched \\(over ${MAX_GAPS} gaps a call\\): g${MAX_GAPS}; g${MAX_GAPS + 1}$`));
});

test("the recall tool takes a list of gaps, and the history notice says when to use it only when there are tools", () => {
  assert.equal(RECALL_TOOL.name, "recall");
  assert.deepEqual(RECALL_TOOL.input_schema.required, ["gaps"]);
  assert.equal(RECALL_TOOL.input_schema.properties.gaps.type, "array");
  assert.ok(HISTORY_NOTICE("2026/01/02").endsWith(RECALL_HINT));
  assert.ok(!HISTORY_NOTICE("2026/01/02", false).includes("recall"));
  // The packet's head carries it, so the web chat and the eval reader both get it.
  const { block } = messagePrompt({ system: "S", history, message: "Who fixed the boiler?", profile });
  assert.ok(block.includes(RECALL_HINT));
});

test("the reviewer gets Haiku, the pinned rules, the message and the draft, and nothing else", () => {
  const req = reviewRequest({ rules: ["always answer in kilometers"], message: "How far is Denver?", draft: "About 600 miles." });
  assert.equal(req.model, REVIEW_MODEL);
  assert.match(REVIEW_MODEL, /haiku/);
  assert.ok(req.max_tokens > 0 && req.max_tokens <= 1000);
  assert.match(req.system, /break a standing rule, or miss something the user asked for/);
  assert.equal(req.messages.length, 1);
  assert.equal(req.messages[0]!.content, '<rules>\n- "always answer in kilometers"\n</rules>\n\n<message>\nHow far is Denver?\n</message>\n\n<draft>\nAbout 600 miles.\n</draft>');
  assert.match(reviewRequest({ rules: [], message: "m", draft: "d" }).messages[0]!.content, /<rules>\n\(none\)\n<\/rules>/);
});

test("only a verdict that starts with FIX flags the draft", () => {
  assert.equal(reviewNote("OK"), undefined);
  assert.equal(reviewNote("  ok.\n"), undefined);
  assert.equal(reviewNote(""), undefined);
  assert.equal(reviewNote("Looks fine, though FIX: nothing"), undefined);
  assert.equal(reviewNote("FIX: gives miles, but the user's rule says kilometers."), "gives miles, but the user's rule says kilometers.");
  assert.equal(reviewNote("**FIX:** answers one of the two questions"), "answers one of the two questions");
  assert.equal(reviewNote("fix - missed the date"), "missed the date");
  assert.equal(reviewNote("Fixed nothing, it's fine."), undefined);
  assert.match(reviewNote("FIX")!, /without saying why/);
  assert.match(REVISE_NOTE("missed the date"), /flagged it: missed the date\n\nWrite the reply again/);
});

test("the cost meter prices a side call on its own model, the same in Beep and a classic chat", () => {
  const review = { at: 0, model: REVIEW_MODEL, input: 2000, output: 20 };
  const main = { at: 0, input: 500, cacheRead: 1000, output: 100 };
  const turn = (calls: (typeof main | typeof review)[]) => compareCost([{ model: "claude-opus-5-5", message: "x".repeat(350), context: 400, calls }], { ttl: 5 * MINUTE });
  const without = turn([main]);
  const withReview = turn([main, review]);
  const usd = costOf(REVIEW_MODEL, review);
  assert.ok(Math.abs(withReview.beep - without.beep - usd) < 1e-12);
  assert.ok(Math.abs(withReview.classic - without.classic - usd) < 1e-12);
  assert.equal(withReview.peak, without.peak);
  assert.equal(withReview.turns, 1);
});
