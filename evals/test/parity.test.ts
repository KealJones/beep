// The packet arm against the web app's real request: apps/web sendTurn with a fake fetch, on the real-chat fixture and a
// bad-query case. The messages must be equal, and both system prompts end on the same day line, so a drift fails here.
import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { PROFILES, withToday, type Session } from "@beep/core";
import { sendTurn, SYSTEM as WEB_SYSTEM } from "../../apps/web/src/chat.ts";
import { firstMessages, SYSTEM, today } from "../src/arms.ts";
import { badQueryQuestions } from "../src/bad-query.ts";
import { embedderFor } from "../src/embedder.ts";
import type { Question } from "../src/longmemeval.ts";
import { handQuestions, loadHandWritten, loadPicked } from "../src/real-chats.ts";

const profile = PROFILES.claude;
const FIXTURE = fileURLToPath(new URL("../sets/real-chats/fixture", import.meta.url));

/** What the web app sends for the question's message on the question's day, from a fake fetch. */
async function appRequest(q: Question): Promise<{ system: string; messages: unknown[] }> {
  const [y, m, d] = today(q).slice(0, 10).split("/").map(Number);
  let body: { system: { text: string }[]; messages: unknown[] } | undefined;
  const fetch = (async (_url: string, init: RequestInit) => {
    body = JSON.parse(String(init.body));
    return new Response(JSON.stringify({ content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } }), { status: 200 });
  }) as unknown as typeof globalThis.fetch;
  const history = structuredClone(q.sessions) as Session[];
  await sendTurn(history, q.question, { apiKey: "k", model: "claude-haiku-5-5", now: new Date(y!, m! - 1, d!, 12), fetch, embed: embedderFor(profile) });
  return { system: body!.system[0]!.text, messages: body!.messages };
}

async function assertSame(q: Question) {
  const app = await appRequest(q);
  const evals = firstMessages("packet", q, profile);
  assert.deepEqual(evals.messages, app.messages, q.id);
  // The base prompts differ (a listed gap); the day line is built by the same core function in both.
  assert.equal(app.system, withToday(WEB_SYSTEM, today(q)));
  assert.equal(evals.system, withToday(SYSTEM, today(q)));
}

test("on every real-chat fixture question, the packet arm sends the web app's messages", async () => {
  const qs = handQuestions(loadPicked(FIXTURE), loadHandWritten(FIXTURE));
  // Two are asked mid-day, so today's turns ride along raw in both.
  assert.ok(qs.some((q) => q.current && q.sessions.some((s) => s.id === q.current)));
  for (const q of qs) await assertSame(q);
});

test("on a bad-query case, the bad prefetched query is the one the web app runs", async () => {
  const filler = (i: number): Session => ({ id: `2023/04/${String(i + 1).padStart(2, "0")} (Sat)`, date: `2023/04/${String(i + 1).padStart(2, "0")} (Sat)`, turns: [{ role: "user", content: `garden bed ${i}: tomatoes and basil` }, { role: "assistant", content: `Bed ${i}: six hours of sun. ${"Water deeply. ".repeat(20)}` }] });
  const original: Question = {
    id: "q1",
    type: "single-session-user",
    question: "What play did I attend at the community theater?",
    date: "2023/05/30 (Tue) 23:40",
    answer: "The Glass Menagerie",
    abstention: false,
    sessions: [...Array.from({ length: 10 }, (_, i) => filler(i)), { id: "2023/04/20 (Thu)", date: "2023/04/20 (Thu)", turns: [{ role: "user", content: "The play I attended at the community theater was The Glass Menagerie." }, { role: "assistant", content: "A classic!" }] }],
    evidence: { sessions: ["2023/04/20 (Thu)"], turns: ["2023/04/20 (Thu)#0"] },
  };
  const [bad] = badQueryQuestions([original], [{ id: "vague", question: "q1", kind: "vague", message: "what was the name of that show again?" }], false);
  await assertSame(bad!);
  assert.match(JSON.stringify((await appRequest(bad!)).messages), /"input":\{"query":"what was the name of that show again\?"\}/);
});
