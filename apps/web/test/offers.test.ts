// The model's offers calls through the web chat's own turn, on each provider: a reply with text and only offers calls
// ends in one model call, the reply turn keeps the calls for the offers ledger, its text has no tool syntax, and the next
// turn's request is valid (no call without its result) and lists the offer by ID.
import assert from "node:assert/strict";
import { test } from "node:test";
import { anthropicProvider, emptyLedger, localProvider, loopStates, OFFERS_HEAD, openAIProvider, sessionsOf, updateLedger, type LocalModel, type LogTurn, type Provider } from "@beep/core";
import { sendTurn } from "../src/chat.ts";
import { DEFAULT_PERMISSIONS } from "../src/permissions.ts";
import { PROFILES, type Profile } from "@beep/core";

const now = new Date(2026, 11, 2, 12);
const later = new Date(2026, 11, 2, 12, 5);
const perms = { ...DEFAULT_PERMISSIONS, capPerHour: Infinity };
const OFFER = { make: ["Draft the landlord email"] };

/** Runs two turns on `provider`; `sent` is every request body the provider saw, as it sent them. */
async function twoTurns(provider: Provider, sent: () => unknown[], profile: Profile = PROFILES.claude) {
  const log: LogTurn[] = [];
  const ledger = emptyLedger();
  const first = await sendTurn(log, "my landlord still hasn't fixed the heater", { apiKey: "k", model: "m", provider, profile, now, permissions: perms, offers: ledger });
  const afterFirst = sent().length;
  await sendTurn(log, "what's a good soup", { apiKey: "k", model: "m", provider, profile, now: later, permissions: perms, offers: ledger });
  updateLedger(ledger, log);
  return { log, ledger, first, afterFirst, second: sent()[afterFirst] };
}

const check = (r: Awaited<ReturnType<typeof twoTurns>>, secondText: string) => {
  assert.equal(r.afterFirst, 1, "one model call: no round just to hand back 'recorded'");
  assert.equal(r.first.answer, "That's past the 7 days your lease allows. Want me to draft an email?");
  assert.deepEqual(r.log[1]!.offers, [OFFER]);
  assert.deepEqual(loopStates(r.ledger, sessionsOf(r.log)).map((l) => [l.key, l.status]), [[`${r.log[1]!.id}/0`, "open"]]);
  assert.ok(r.first.steps.some((s) => s.tool === "offers" && s.label === "noted 1 offer"));
  assert.ok(secondText.includes(OFFERS_HEAD) && secondText.includes(`[${r.log[1]!.id}/0] "Draft the landlord email"`), "the next packet lists it by ID");
};

test("Anthropic: text plus an offers call is one call, and the next request has no dangling tool_use", async () => {
  const bodies: { messages: { role: string; content: unknown }[]; tools: { name: string }[] }[] = [];
  const replies = [
    { content: [{ type: "text", text: "That's past the 7 days your lease allows. Want me to draft an email?" }, { type: "tool_use", id: "o1", name: "offers", input: OFFER }], stop_reason: "tool_use" },
    { content: [{ type: "text", text: "Lentil." }], stop_reason: "end_turn" },
  ];
  const fetch = (async (_u: string, init: RequestInit) => (bodies.push(JSON.parse(String(init.body))), new Response(JSON.stringify(replies.shift())))) as unknown as typeof globalThis.fetch;
  const provider = anthropicProvider("k");
  const r = await twoTurns({ ...provider, call: (req) => provider.call(req, fetch) }, () => bodies);
  assert.ok(bodies[0]!.tools.some((t) => t.name === "offers"));
  const second = bodies[1]!;
  assert.ok(!JSON.stringify(second.messages).includes("tool_use"));
  assert.ok(second.messages.every((m) => typeof m.content === "string"));
  check(r, second.messages.map((m) => String(m.content)).join("\n"));
});

test("OpenAI-compatible: the same, with function calls", async () => {
  const bodies: { messages: { role: string; content: unknown; tool_calls?: unknown }[] }[] = [];
  const replies = [
    { choices: [{ message: { content: "That's past the 7 days your lease allows. Want me to draft an email?", tool_calls: [{ id: "c1", type: "function", function: { name: "offers", arguments: JSON.stringify(OFFER) } }] }, finish_reason: "tool_calls" }] },
    { choices: [{ message: { content: "Lentil." }, finish_reason: "stop" }] },
  ];
  const fetch = (async (_u: string, init: RequestInit) => (bodies.push(JSON.parse(String(init.body))), new Response(JSON.stringify(replies.shift())))) as unknown as typeof globalThis.fetch;
  const provider = openAIProvider({ name: "Groq", baseUrl: "https://api.groq.com/openai/v1", key: "gsk" });
  const r = await twoTurns({ ...provider, call: (req) => provider.call(req, fetch) }, () => bodies);
  assert.ok(!bodies[1]!.messages.some((m) => m.tool_calls || m.role === "tool"));
  check(r, bodies[1]!.messages.map((m) => String(m.content)).join("\n"));
});

test("LFM3 on the device: the same, with its XML calls, which never reach the saved reply", async () => {
  const prompts: string[] = [];
  const replies = [
    `That's past the 7 days your lease allows. Want me to draft an email?<tool_call>\n<function=offers>\n<parameter=make>\n["Draft the landlord email"]\n</parameter>\n</function>\n</tool_call>`,
    "Lentil.",
  ];
  const llm: LocalModel = { model: { ctx: 6000 }, items: (p) => p.split(/\s+/), generate: async (p) => (prompts.push(p), replies.shift() ?? "") };
  const r = await twoTurns(localProvider("LFM3 1.7B", async () => llm), () => prompts, PROFILES.smallLocal);
  assert.ok(!r.log[1]!.content.includes("tool_call"));
  assert.ok(!prompts[1]!.includes("<function=offers>"), "the next prompt carries no earlier call");
  check(r, prompts[1]!);
});
