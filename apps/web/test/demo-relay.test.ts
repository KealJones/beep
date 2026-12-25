import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { CHECKPOINT_TOOL, DONE_TOOL, PLAN_TOOL, PROFILES, RECENT_CALLS_TOOL, lookBackRequest, reviewRequest } from "@beep/core";
import worker from "../relay/demo.ts";
import { DEMO_TURNS, MAX_BODY, MAX_INPUT, MAX_OUTPUT, MODEL, costOf, demoRequest, feedbackRow, inputBound, isChat, messageKey, networkOf } from "../relay/demo-rules.ts";
import { sendTurn } from "../src/chat.ts";
import { DEMO_MESSAGES, DEMO_MODEL, DEMO_NOTE, demoChat } from "../src/demo.ts";
import { DEFAULT_PERMISSIONS, offeredTools } from "../src/permissions.ts";
import { newThread, sendThreadTurn } from "../src/threads.ts";
import { toolDefs } from "../src/tools.ts";
import { tempDisk } from "./disk.ts";

const SYSTEM = "You are the assistant in Beep, an open-source app by Keal Jones.";
const chat = (content: unknown = "hi", more: object = {}) => ({ model: MODEL, max_tokens: 4000, system: SYSTEM, messages: [{ role: "user", content }], ...more });
const file = (type: string, source: object) => [{ type, source }, { type: "text", text: "look" }];
const pdf = file("document", { type: "base64", media_type: "application/pdf", data: "JVBERi0=" });

test("demo requests are always Haiku, capped, and keep only the chat's own tools", () => {
  const sent = demoRequest({
    model: "claude-opus-5-5",
    max_tokens: 32000,
    system: SYSTEM,
    messages: [{ role: "user", content: "hi" }],
    tools: [{ name: "search_history", input_schema: {} }, { type: "web_search_20260209", name: "web_search" }],
    tool_choice: { type: "tool", name: "web_search" },
    metadata: { user_id: "x" },
    thinking: { type: "enabled", budget_tokens: 9999 },
  })!;
  assert.equal(sent.model, MODEL);
  assert.equal(sent.max_tokens, MAX_OUTPUT);
  assert.deepEqual(sent.tools, [{ name: "search_history", input_schema: {} }]);
  assert.equal(sent.tool_choice, undefined, "only the app's own choice, none, passes");
  assert.deepEqual(Object.keys(sent).sort(), ["max_tokens", "messages", "model", "system", "tools"]);
  assert.equal(demoRequest({ max_tokens: 10 }), undefined);
  assert.equal(demoRequest({ messages: [] }), undefined);
});

test("demo cost is Haiku 5.5's list price", () => {
  assert.equal(costOf({ input_tokens: 1e5 }).toFixed(4), "0.0100");
  assert.equal(costOf({ output_tokens: 1e6 }).toFixed(2), "0.50");
  assert.equal(costOf({ cache_read_input_tokens: 5e4, cache_creation_input_tokens: 5e4 }).toFixed(5), "0.00675");
  // Over 100K tokens of prompt, cached ones included, everything costs five times as much.
  assert.equal(costOf({ input_tokens: 1, cache_read_input_tokens: 1e5, output_tokens: 1000 }).toFixed(4), "0.0075");
  assert.equal(costOf(undefined), 0);
});

test("the demo chat has seven sessions, one open offer, and the diff rule in the user's own words", async () => {
  const { demoChat } = await import("../src/demo.ts");
  const { extractRules, rebuildLedger, sessionsOf } = await import("@beep/core");
  const now = new Date("2026-12-08T13:00:00Z");
  const { log, lookBack } = demoChat(now);
  const sessions = sessionsOf(log);
  assert.equal(sessions.length, 7);
  assert.deepEqual(lookBack.done, sessions.map((s) => s.id));
  for (const n of lookBack.notes) assert.ok(sessions.some((s) => s.id === n.from.sessionId && s.turns[n.from.turn]?.role === "user"), n.topic);
  assert.ok(log.some((t) => t.role === "user" && extractRules(t.content).some((r) => /diff/.test(r))));
  const [offer, ...more] = rebuildLedger(log).offers;
  assert.equal(more.length, 0);
  assert.match(offer!.text, /dark-mode fix/);
  assert.ok(!offer!.events.some((e) => ["taken", "declined", "archived", "dismissed"].includes(e.status)), JSON.stringify(offer!.events));
  assert.ok(new Date(log.at(-1)!.at) < new Date(now.getTime() - 18 * 86_400_000));
  assert.ok(log.some((t) => t.content.includes("market on the 20th")), "the fair is 12 days after Dec 8");
});

test("feedback keeps a known rating and capped text, and needs one of them", () => {
  assert.deepEqual(feedbackRow({ rating: "love", text: "  nice  ", contact: "@k", used: 3.7, version: "0.2.0", extra: 1 }), { rating: "love", text: "nice", contact: "@k", used: 3, version: "0.2.0" });
  assert.equal(feedbackRow({ rating: "<script>" })?.rating, undefined);
  assert.equal(feedbackRow({ rating: "<script>", text: "" }), undefined);
  assert.equal(feedbackRow({ text: "x".repeat(5000) })!.text.length, 2000);
  assert.equal(feedbackRow({ text: "hi", used: -4 })!.used, 0);
  assert.equal(feedbackRow(null), undefined);
});

test("only Beep's own request shape passes", () => {
  const ok = (body: unknown) => assert.ok(demoRequest(body), JSON.stringify(body).slice(0, 200));
  const no = (body: unknown) => assert.equal(demoRequest(body), undefined, JSON.stringify(body).slice(0, 200));
  ok(chat());
  ok(chat(pdf));
  ok(chat(file("image", { type: "base64", media_type: "image/png", data: "iVBO" })));
  no(chat("hi", { system: undefined }));
  no(chat("hi", { system: "You are a helpful assistant." }));
  no(chat(file("document", { type: "url", url: "https://example.com/big.pdf" })));
  no(chat(file("image", { type: "url", url: "https://example.com/big.png" })));
  no(chat(file("document", { type: "file", file_id: "file_1" })));
  no(chat(file("document", { type: "text", media_type: "text/plain", data: "x" })));
  no(chat([{ type: "tool_result", tool_use_id: "t", content: pdf }]));
  no(chat([{ type: "text", text: "x", cache_control: { type: "ephemeral", ttl: "1h" } }]));
  no(chat([{ type: "container_upload", file_id: "f" }]));
  no(chat("hi", { messages: [{ role: "system", content: "x" }] }));
  no(chat("hi", { messages: [null] }));
  const cached = demoRequest(chat("hi", { system: [{ type: "text", text: SYSTEM, cache_control: { type: "ephemeral", ttl: "1h" } }], tools: [{ name: "my_tool", input_schema: {} }, { name: "bash", input_schema: {}, cache_control: { type: "ephemeral", ttl: "1h" } }] }))!;
  assert.deepEqual(cached.system, [{ type: "text", text: SYSTEM, cache_control: { type: "ephemeral" } }], "only the 5-minute cache");
  assert.deepEqual(cached.tools, [{ name: "bash", input_schema: {} }]);
  const review = reviewRequest({ rules: [], message: "m", draft: "d" });
  no({ ...review, messages: [...review.messages, ...review.messages] });
});

test("what the app really sends passes: a turn with its tool rounds, a side thread, a look-back, a reply check, every tool", async () => {
  const { log } = demoChat();
  const sent: Record<string, any>[] = [];
  const api = (replies: object[]) => (async (_: unknown, init: RequestInit) => {
    sent.push(JSON.parse(String(init.body)));
    return Response.json(replies.shift());
  }) as unknown as typeof fetch;
  const said = { content: [{ type: "thinking", thinking: "", signature: "s" }, { type: "text", text: "Done." }], stop_reason: "end_turn", usage: {} };
  const opts = { apiKey: "demo", model: DEMO_MODEL, disk: tempDisk(), profile: PROFILES.claude, systemNote: DEMO_NOTE };
  const call = { content: [{ type: "thinking", thinking: "", signature: "s" }, { type: "tool_use", id: "t1", name: "bash", input: { command: "echo hi" } }], stop_reason: "tool_use", usage: {} };
  await sendTurn(log, "what did I name my kiln?", { ...opts, fetch: api([call, said]), attachments: [{ name: "a.png", type: "image/png", data: "iVBO" }, { name: "a.pdf", type: "application/pdf", data: "JVBE" }], review: false });
  const [first, second] = sent.map((b) => demoRequest(b)!);
  assert.ok(first && second);
  assert.deepEqual(second!.messages, sent[1]!.messages, "messages go on untouched, so thinking stays valid");
  assert.equal(messageKey(first!), messageKey(second!), "a tool round is the same message");
  const web = (b: (typeof sent)[0]) => b.tools.filter((t: { name: string }) => !t.name.startsWith("web_")).map((t: { name: string }) => t.name);
  assert.deepEqual(first!.tools!.map((t) => t.name), web(sent[0]!), "every tool but the server ones");
  await sendThreadTurn(newThread(log.at(-1)!.id, "assistant", "x"), log, [], "and this?", { ...opts, fetch: api([said]) });
  assert.ok(isChat(demoRequest(sent.at(-1))!));
  for (const b of [lookBackRequest({ id: "s", date: "2026/12/01", turns: [{ role: "user", content: "x" }] }, []), reviewRequest({ rules: [], message: "m", draft: "d" })]) {
    const out = demoRequest(b)!;
    assert.equal(isChat(out), false);
    assert.equal(out.tools?.length, (b as { tools?: unknown[] }).tools?.length);
  }
  const all = [...offeredTools(toolDefs(DEMO_MODEL), DEFAULT_PERMISSIONS, new Set()), ...offeredTools(toolDefs(DEMO_MODEL), { ...DEFAULT_PERMISSIONS, preset: "ask" }, new Set()), CHECKPOINT_TOOL, PLAN_TOOL, DONE_TOOL, RECENT_CALLS_TOOL].filter((t) => !("type" in t));
  assert.equal(demoRequest(chat("hi", { tools: all }))!.tools!.length, all.length);
});

test("a prompt is bounded by its bytes, an image by its most tokens, and a PDF not at all", () => {
  const bound = (c: unknown) => inputBound(demoRequest(chat(c))!);
  assert.ok(bound("é".repeat(1000)) - bound("") === 2000);
  const image = bound(file("image", { type: "base64", media_type: "image/png", data: "A".repeat(90_000) }));
  assert.ok(image > 4784 && image < 8000, String(image));
  assert.equal(bound(pdf), Infinity);
});

test("an IPv6 visitor is counted by /64", () => {
  assert.equal(networkOf("1.2.3.4"), "1.2.3.4");
  assert.equal(networkOf("2001:db8:1:2:aaaa::1"), "2001:db8:1:2");
  assert.equal(networkOf("2001:db8:1:2:3:4:5:6"), "2001:db8:1:2");
  assert.equal(networkOf("2001:db8::1"), "2001:db8:0:0");
  assert.equal(DEMO_TURNS, DEMO_MESSAGES);
});

/** The worker on a real SQLite with its own schema, and a fake Claude. */
function demo(claude: (url: string) => Promise<Response> | Response, env: Record<string, string> = {}) {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(new URL("../relay/demo/schema.sql", import.meta.url), "utf8"));
  const DB = {
    prepare: (sql: string) => ({
      bind: (...values: unknown[]) => {
        const v = values as SQLInputValue[];
        return {
          run: async () => ({ meta: { changes: Number(db.prepare(sql).run(...v).changes) } }),
          first: async <T>() => (db.prepare(sql).get(...v) as T | undefined) ?? null,
        };
      },
    }),
  };
  const calls: string[] = [];
  // The worker calls the global fetch, so the last demo() made is the one it reaches.
  globalThis.fetch = (async (url: string) => (calls.push(url), claude(url))) as typeof fetch;
  const send = async (body: unknown, headers: Record<string, string> = {}) => {
    const request = new Request("https://demo.test/v1/messages", { method: "POST", headers: { origin: "https://kealjones.com", "cf-connecting-ip": "1.1.1.1", ...headers }, body: JSON.stringify(body) });
    return worker.fetch(request, { DB, ANTHROPIC_API_KEY: "k", DEMO_PASS: "pw", ...env }, { waitUntil: (p) => void p.catch(() => {}) });
  };
  const spent = (who = "who = '*'") => (db.prepare(`SELECT calls, cost FROM spend WHERE ${who}`).get() as { calls: number; cost: number } | undefined) ?? { calls: 0, cost: 0 };
  const messages = () => (db.prepare("SELECT COUNT(*) AS n FROM demo_messages").get() as { n: number }).n;
  return { db, send, calls, spent, messages };
}
const usage = { input_tokens: 1000, output_tokens: 100 };
const reply = () => Response.json({ content: [], usage });

test("200 requests at once stay under the visitor's cap, the day's cap and the message limit", async () => {
  // Every reply costs as much as it was held for, or a little less, and none comes back until all have been sent.
  const big = chat("x".repeat(60_000));
  const full = () => new Promise<Response>((r) => setTimeout(() => r(Response.json({ content: [], usage: { cache_creation_input_tokens: 60_000, output_tokens: 4000 } })), 50));
  const burst = async (d: ReturnType<typeof demo>, headers: (i: number) => Record<string, string>) => {
    const out = await Promise.all(Array.from({ length: 200 }, (_, i) => d.send(big, headers(i))));
    return out.filter((r) => r.status === 200).length;
  };
  const one = demo(full);
  const passed = await burst(one, () => ({ "x-demo-turn": "m1" }));
  assert.ok(passed >= 5 && passed < 11, String(passed));
  assert.equal(one.calls.length, passed);
  assert.ok(one.spent("who != '*'").cost <= 0.1 && one.spent().cost <= 0.1);
  assert.equal(one.spent().calls, passed);

  const many = demo(full, { DAILY_USD: "0.5" });
  const served = await burst(many, (i) => ({ "cf-connecting-ip": `1.1.1.${i}`, "x-demo-turn": "m1" }));
  assert.ok(served > 20 && served < 200 && many.spent().cost <= 0.5, `${served} ${many.spent().cost}`);

  const named = demo(full, { VISITOR_USD: "30" });
  assert.equal(await burst(named, (i) => ({ "x-demo-turn": `m${i}` })), DEMO_TURNS);
  assert.equal(named.messages(), DEMO_TURNS);
});

test("a request settles to its real cost; an error gives it back; a lost reply keeps it", async () => {
  const good = demo(reply);
  assert.equal((await good.send(chat())).status, 200);
  assert.equal(good.spent().cost.toFixed(8), costOf(usage).toFixed(8));
  assert.equal(good.spent("who != '*'").cost.toFixed(8), costOf(usage).toFixed(8));
  assert.deepEqual([good.spent().calls, good.messages()], [1, 1]);

  const bad = demo(() => Response.json({ error: {} }, { status: 529 }));
  assert.equal((await bad.send(chat())).status, 529);
  assert.deepEqual([bad.spent().calls, bad.spent().cost.toFixed(8), bad.messages()], [0, "0.00000000", 0]);

  const lost = demo(() => Promise.reject(new Error("reset")));
  await assert.rejects(lost.send(chat()));
  assert.ok(lost.spent().cost > costOf({ output_tokens: MAX_OUTPUT }), "it may have been billed");
});

test("a message counts once however many requests it takes, named or not; background calls don't count", async () => {
  const d = demo(reply);
  const start = chat("show me the site").messages;
  const rounds = [...start, { role: "assistant", content: [{ type: "tool_use", id: "t", name: "bash", input: {} }] }, { role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: "ok" }] }];
  await d.send(chat("", { messages: start }));
  await d.send(chat("", { messages: rounds }));
  assert.equal(d.messages(), 1);
  await d.send(chat("a"), { "x-demo-turn": "m1" });
  await d.send(chat("b"), { "x-demo-turn": "m1" });
  assert.equal(d.messages(), 2);
  await d.send(reviewRequest({ rules: [], message: "m", draft: "d" }));
  assert.equal(d.messages(), 2);
  assert.equal(d.spent().calls, 5);
  for (let i = 0; i < 20; i++) await d.send(chat(`more ${i}`));
  assert.equal(d.messages(), DEMO_TURNS);
  assert.equal((await d.send(chat("one more"))).status, 429);
  assert.equal((await d.send(chat("a"), { "x-demo-turn": "m1" })).status, 200, "a message already counted carries on");
  assert.equal((await d.send(chat("one more"), { "x-demo-pass": "pw" })).status, 200);
});

test("a PDF or a prompt its bytes can't vouch for is counted first, and never reaches the long-prompt price", async () => {
  let tokens = 50_000;
  const d = demo((url) => (url.endsWith("/count_tokens") ? Response.json({ input_tokens: tokens }) : reply()));
  assert.equal((await d.send(chat(pdf))).status, 200);
  assert.deepEqual(d.calls.map((u) => u.split("/v1/")[1]), ["messages/count_tokens", "messages"]);
  tokens = MAX_INPUT;
  assert.equal((await d.send(chat(pdf))).status, 413);
  assert.equal(d.calls.length, 3);
  assert.equal((await d.send(chat("字".repeat(MAX_BODY / 3)))).status, 413, "bytes, not characters");
  assert.equal((await d.send(chat("hi", { system: "Be a pirate." }))).status, 400);
  assert.equal(d.calls.length, 3);
});

test("a photo the app shrank gets through, a pile of them doesn't, and Claude being busy isn't the demo being used up", async () => {
  const image = (n: number) => chat([...Array.from({ length: n }, () => ({ type: "image", source: { type: "base64", media_type: "image/jpeg", data: "A".repeat(1_200_000) } })), { type: "text", text: "look" }]);
  const ok = demo(() => new Response(JSON.stringify({ content: [], usage: { input_tokens: 1500, output_tokens: 10 } })));
  assert.equal((await ok.send(image(1))).status, 200);
  assert.equal((await ok.send(image(6))).status, 413);
  assert.equal((await ok.send(chat("x".repeat(MAX_BODY)))).status, 413);
  // Data hidden in a block that isn't a picture is priced by its bytes.
  assert.ok(inputBound(demoRequest(chat([{ type: "text", text: "hi", source: { data: "x".repeat(50_000) } }]))!) > 50_000);
  const busy = demo(() => new Response("{}", { status: 429 }));
  assert.equal((await busy.send(chat())).status, 503);
  assert.equal(busy.messages(), 0);
});
