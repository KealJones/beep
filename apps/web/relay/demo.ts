// A Cloudflare Worker that answers the web chat's demo mode (src/demo.ts) with Claude Haiku 5.5 on the site's own key,
// so someone without a key can try Beep. It's a Messages API proxy that takes only what the app sends (demoRequest):
// Beep's own system prompts and tools, no server tools like web search, and files only as base64. The model is always
// Haiku 5.5, a reply at most MAX_OUTPUT tokens (what the app asks for anyway), a request at most MAX_BODY bytes and MAX_INPUT
// tokens, and spending stops at a per-visitor and a daily cap. A copied prompt still gets in, so the caps are what holds: each
// request's worst case is set aside before Claude is called and settled to the real cost after.
// Visitors are counted by a hash of their IP (an IPv6 one's /64) and the day; the IP itself is never stored.
//
// Deployed as beep-demo on kealjones' Cloudflare (D1 database beep-demo). To deploy your own, from apps/web/relay/demo:
// `npx wrangler d1 create beep-demo` (put its id in wrangler.toml), `npx wrangler d1 execute beep-demo --remote --file
// schema.sql`, `npx wrangler secret put ANTHROPIC_API_KEY`, `npx wrangler deploy`, then point VITE_DEMO_URL in
// .github/workflows/pages.yml and pr-preview.yml at https://beep-demo.<subdomain>.workers.dev/v1/messages.
// Today's spend: npx wrangler d1 execute beep-demo --remote --command "SELECT * FROM spend WHERE day = date('now')"
//
// It also takes feedback: POST /feedback from the app, FEEDBACK_PER_DAY per visitor. Read it in the feedback table.

interface D1 {
  prepare(sql: string): { bind(...values: unknown[]): { run(): Promise<{ meta: { changes: number } }>; first<T>(): Promise<T | null> } };
}
interface Env {
  DB: D1;
  ANTHROPIC_API_KEY: string;
  /** Dollars the whole demo may spend in a UTC day. */
  DAILY_USD?: string;
  /** Dollars one visitor may spend in a UTC day. */
  VISITOR_USD?: string;
  /** A tester's pass (sent as x-demo-pass): no per-visitor message or dollar limit; the daily total still holds. */
  DEMO_PASS?: string;
}

import { DEMO_TURNS, FEEDBACK_PER_DAY, MAX_BODY, MAX_FILES, MAX_INPUT, ORIGINS, bytesOf, costOf, demoRequest, feedbackRow, inputBound, isChat, messageKey, networkOf, worstCost, type DemoBody, type Usage, tooLong } from "./demo-rules.ts";

const json = (status: number, body: unknown, origin: string) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...cors(origin) } });
const cors = (origin: string) => ({ "access-control-allow-origin": origin, "access-control-allow-methods": "GET, POST, OPTIONS", "access-control-allow-headers": "content-type, anthropic-version, x-demo-pass, x-demo-turn", "access-control-max-age": "86400", vary: "origin" });
const limit = (message: string, origin: string) => json(429, { type: "error", error: { type: "demo_limit", message } }, origin);

const tooBig = (origin: string) => json(413, { type: "error", error: { type: "demo_limit", message: "That's more than the demo sends in one go." } }, origin);

async function hashOf(text: string): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(hash).slice(0, 12)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
const visitorOf = (request: Request, day: string) => hashOf(`${day}|${networkOf(request.headers.get("cf-connecting-ip") ?? "unknown")}`);

const claude = (path: string, body: unknown, env: Env) =>
  fetch(`https://api.anthropic.com/v1/${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": env.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01" },
    body: JSON.stringify(body),
  });

export default {
  async fetch(request: Request, env: Env, ctx: { waitUntil(work: Promise<unknown>): void }): Promise<Response> {
    const path = new URL(request.url).pathname;
    const origin = request.headers.get("origin") ?? "";
    if (!ORIGINS.includes(origin)) return new Response("Forbidden", { status: 403 });
    if (path !== "/v1/messages" && path !== "/feedback" && path !== "/v1/status") return new Response("Not found", { status: 404, headers: cors(origin) });
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors(origin) });
    const day = new Date().toISOString().slice(0, 10);
    const who = await visitorOf(request, day);
    const pass = !!env.DEMO_PASS && request.headers.get("x-demo-pass") === env.DEMO_PASS;
    const turns = async () => (pass ? 0 : ((await env.DB.prepare("SELECT COUNT(*) AS n FROM demo_messages WHERE day = ? AND who = ?").bind(day, who).first<{ n: number }>())?.n ?? 0));
    // What the setup asks before offering the demo: how many of today's messages this visitor has left.
    if (path === "/v1/status") return json(200, { left: Math.max(0, DEMO_TURNS - (await turns())) }, origin);
    if (request.method !== "POST") return new Response("Method not allowed", { status: 405, headers: cors(origin) });
    if (path === "/feedback") return postFeedback(request, env, origin);

    const text = await request.text();
    const bytes = bytesOf(text);
    if (bytes > MAX_BODY + MAX_FILES) return tooBig(origin);
    let body: DemoBody | undefined;
    try {
      body = demoRequest(JSON.parse(text));
    } catch {
      body = undefined;
    }
    if (!body) return json(400, { type: "error", error: { type: "invalid_request_error", message: "Not a chat request." } }, origin);
    if (tooLong(body, bytes)) return tooBig(origin);

    const work = relay(body, { env, origin, day, who, pass, named: request.headers.get("x-demo-turn") });
    ctx.waitUntil(work); // So a visitor who hangs up (a cancelled turn) still has the real cost settled.
    return work;
  },
};

/** Sends one request to Claude, with its message counted and its worst cost set aside first. */
async function relay(body: DemoBody, { env, origin, day, who, pass, named }: { env: Env; origin: string; day: string; who: string; pass: boolean; named: string | null }): Promise<Response> {
  const daily = Number(env.DAILY_USD ?? 30);
  const visitor = pass ? NO_LIMIT : Number(env.VISITOR_USD ?? 0.1);
  let tokens = inputBound(body);
  if (tokens > MAX_INPUT) {
    // Someone already out of budget doesn't get to use the counting either; the real check is below.
    const spent = await env.DB.prepare("SELECT MAX(who = '*' AND cost >= ?3) AS day, MAX(who = ?2 AND cost >= ?4) AS visitor FROM spend WHERE day = ?1 AND who IN ('*', ?2)").bind(day, who, daily, visitor).first<{ day: number | null; visitor: number | null }>();
    if (spent?.day) return limit(OUT_TODAY, origin);
    if (spent?.visitor) return limit(USED_UP, origin);
    // Too long to vouch for by its bytes, or a PDF: the API counts it, for free.
    const { max_tokens: _, ...prompt } = body;
    const res = await claude("messages/count_tokens", prompt, env);
    const reply = await res.text();
    if (!res.ok) return new Response(reply, { status: passOn(res.status), headers: { "content-type": "application/json", ...cors(origin) } });
    tokens = Math.ceil((JSON.parse(reply) as { input_tokens: number }).input_tokens * 1.1); // Its count is an estimate.
    if (!(tokens <= MAX_INPUT)) return tooBig(origin);
  }

  // The app names the user message every request of it belongs to (x-demo-turn), so tool rounds, retries and fresh
  // contexts of one message count once. Background calls (a look-back, a reply check) don't count, only their cost does.
  // Each limit is checked and taken in one statement, so requests sent at once can't all pass on the same count.
  const id = !isChat(body) ? undefined : named && /^[\w-]{1,64}$/.test(named) ? named : await hashOf(messageKey(body));
  let counted = false;
  if (id) {
    const added = await env.DB.prepare("INSERT OR IGNORE INTO demo_messages (day, who, id) SELECT ?1, ?2, ?3 WHERE (SELECT COUNT(*) FROM demo_messages WHERE day = ?1 AND who = ?2) < ?4").bind(day, who, id, pass ? NO_LIMIT : DEMO_TURNS).run();
    counted = added.meta.changes > 0;
    if (!counted && !(await env.DB.prepare("SELECT 1 AS y FROM demo_messages WHERE day = ? AND who = ? AND id = ?").bind(day, who, id).first()))
      return limit(`That's today's ${DEMO_TURNS} demo messages. Add your own Claude key, or use the free on-device model, to keep going.`, origin);
  }
  const uncount = async () => void (counted && (await env.DB.prepare("DELETE FROM demo_messages WHERE day = ? AND who = ? AND id = ?").bind(day, who, id).run()));

  const held = worstCost(tokens, body);
  const taken = await env.DB.prepare(
    "INSERT INTO spend (day, who, calls, cost) SELECT ?1, w, 1, ?3 FROM (SELECT '*' AS w UNION ALL SELECT ?2) " +
      "WHERE COALESCE((SELECT cost FROM spend WHERE day = ?1 AND who = '*'), 0) + ?3 <= ?4 AND COALESCE((SELECT cost FROM spend WHERE day = ?1 AND who = ?2), 0) + ?3 <= ?5 " +
      "ON CONFLICT (day, who) DO UPDATE SET calls = calls + 1, cost = cost + excluded.cost",
  ).bind(day, who, held, daily, visitor).run();
  if (!taken.meta.changes) {
    await uncount();
    const total = (await env.DB.prepare("SELECT cost FROM spend WHERE day = ? AND who = '*'").bind(day).first<{ cost: number }>())?.cost ?? 0;
    return total + held > daily
      ? limit(OUT_TODAY, origin)
      : limit(USED_UP, origin);
  }

  // Anything that throws from here keeps what was set aside: Claude may have run, so the caps count too much, never too little.
  const res = await claude("messages", body, env);
  const reply = await res.text();
  let usage: Usage | undefined;
  try {
    usage = (JSON.parse(reply) as { usage?: Usage }).usage;
  } catch {
    usage = undefined;
  }
  try {
    if (!res.ok) await uncount();
    // An error isn't billed, so it gives everything back.
    if (!res.ok || usage)
      await env.DB.prepare("UPDATE spend SET calls = calls - ?1, cost = cost + ?2 WHERE day = ?3 AND who IN ('*', ?4)").bind(res.ok ? 0 : 1, (res.ok ? costOf(usage) : 0) - held, day, who).run();
  } catch (err) {
    console.error("couldn't settle a request's cost", err); // The visitor still gets the reply.
  }
  return new Response(reply, { status: passOn(res.status), headers: { "content-type": "application/json", ...cors(origin) } });
}
const OUT_TODAY = "The demo is out of budget for today. It comes back at midnight UTC; or add your own Claude key, or use the free on-device model.";
const USED_UP = "You've used today's demo. Add your own Claude key, or use the free on-device model, to keep going.";
/** Claude's own "too many requests" goes on as a 503: the app takes a 429 from here as the demo being used up. */
const passOn = (status: number) => (status === 429 ? 503 : status);
/** A cap no visitor reaches, for a tester's pass. */
const NO_LIMIT = 1e9;

/** Feedback from the app: a rating and a note, kept with the day's visitor hash so one visitor can't flood it. */
async function postFeedback(request: Request, env: Env, origin: string): Promise<Response> {
  const text = await request.text();
  if (text.length > 10_000) return json(413, { error: "Too long." }, origin);
  let row: ReturnType<typeof feedbackRow>;
  try {
    row = feedbackRow(JSON.parse(text));
  } catch {
    row = undefined;
  }
  if (!row) return json(400, { error: "Say something, or pick a rating." }, origin);
  const day = new Date().toISOString().slice(0, 10);
  const who = await visitorOf(request, day);
  const sent = await env.DB.prepare("SELECT COUNT(*) AS n FROM feedback WHERE day = ? AND who = ?").bind(day, who).first<{ n: number }>();
  if ((sent?.n ?? 0) >= FEEDBACK_PER_DAY) return json(429, { error: "That's plenty for today, thank you!" }, origin);
  await env.DB.prepare("INSERT INTO feedback (at, day, who, rating, text, contact, used, version) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
    .bind(new Date().toISOString(), day, who, row.rating, row.text, row.contact, row.used, row.version)
    .run();
  return json(200, { ok: true }, origin);
}
