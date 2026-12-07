// A Cloudflare Worker that answers the web chat's demo mode (src/demo.ts) with Claude Haiku 5.5 on the site's own key,
// so someone without a key can try Beep. It's a Messages API proxy that can't be used as a free Claude: the model is
// always Haiku 5.5, a reply is at most MAX_OUTPUT tokens (what the app asks for anyway), a request at most MAX_BODY bytes (roughly 30K tokens), only
// the chat's own tools pass (no server tools like web search), and spending stops at a per-visitor and a daily cap.
// Visitors are counted by a hash of their IP and the day; the IP itself is never stored.
//
// Deployed as beep-demo on kealjones' Cloudflare (D1 database beep-demo). To deploy your own, from apps/web/relay/demo:
// `npx wrangler d1 create beep-demo` (put its id in wrangler.toml), `npx wrangler d1 execute beep-demo --remote --file
// schema.sql`, `npx wrangler secret put ANTHROPIC_API_KEY`, `npx wrangler deploy`, then point VITE_DEMO_URL in
// .github/workflows/pages.yml and pr-preview.yml at https://beep-demo.<subdomain>.workers.dev/v1/messages.
// Today's spend: npx wrangler d1 execute beep-demo --remote --command "SELECT * FROM spend WHERE day = date('now')"
//
// It also takes feedback: POST /feedback from the app, FEEDBACK_PER_DAY per visitor. Read it in the feedback table.

interface D1 {
  prepare(sql: string): { bind(...values: unknown[]): { run(): Promise<unknown>; first<T>(): Promise<T | null> } };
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

import { DEMO_TURNS, FEEDBACK_PER_DAY, MAX_BODY, ORIGINS, costOf, demoRequest, feedbackRow, startsTurn } from "./demo-rules.ts";

const json = (status: number, body: unknown, origin: string) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...cors(origin) } });
const cors = (origin: string) => ({ "access-control-allow-origin": origin, "access-control-allow-methods": "GET, POST, OPTIONS", "access-control-allow-headers": "content-type, anthropic-version, x-demo-pass, x-demo-turn", "access-control-max-age": "86400", vary: "origin" });
const limit = (message: string, origin: string) => json(429, { type: "error", error: { type: "demo_limit", message } }, origin);

async function visitorOf(request: Request, day: string): Promise<string> {
  const ip = request.headers.get("cf-connecting-ip") ?? "unknown";
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${day}|${ip}`));
  return [...new Uint8Array(hash).slice(0, 12)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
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
    if (text.length > MAX_BODY) return json(413, { type: "error", error: { type: "demo_limit", message: "That's more than the demo sends in one go." } }, origin);
    let body: Record<string, unknown> | undefined;
    try {
      body = demoRequest(JSON.parse(text));
    } catch {
      body = undefined;
    }
    if (!body) return json(400, { type: "error", error: { type: "invalid_request_error", message: "Not a chat request." } }, origin);

    // The app names the user message every request of it belongs to (x-demo-turn), so tool rounds, retries and fresh
    // contexts of one message count once; without the name, a request that starts a message counts as a new one.
    const named = request.headers.get("x-demo-turn");
    const id = named && /^[\w-]{1,64}$/.test(named) ? named : startsTurn(body) ? crypto.randomUUID() : undefined;
    const turn = !!id && !(await env.DB.prepare("SELECT 1 AS y FROM demo_messages WHERE day = ? AND who = ? AND id = ?").bind(day, who, id).first());
    if (turn && (await turns()) >= DEMO_TURNS) return limit(`That's today's ${DEMO_TURNS} demo messages. Add your own Claude key, or use the free on-device model, to keep going.`, origin);
    const spent = async (key: string) => (await env.DB.prepare("SELECT cost FROM spend WHERE day = ? AND who = ?").bind(day, key).first<{ cost: number }>())?.cost ?? 0;
    if ((await spent("*")) >= Number(env.DAILY_USD ?? 30)) return limit("The demo is out of budget for today. It comes back at midnight UTC; or add your own Claude key, or use the free on-device model.", origin);
    if (!pass && (await spent(who)) >= Number(env.VISITOR_USD ?? 0.1)) return limit("You've used today's demo. Add your own Claude key, or use the free on-device model, to keep going.", origin);

    const res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": env.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01" },
      body: JSON.stringify(body),
    });
    const reply = await res.text();
    let usage: Parameters<typeof costOf>[0] | undefined;
    try {
      usage = (JSON.parse(reply) as { usage?: Parameters<typeof costOf>[0] }).usage;
    } catch {
      usage = undefined;
    }
    if (turn && res.ok) await env.DB.prepare("INSERT OR IGNORE INTO demo_messages (day, who, id) VALUES (?, ?, ?)").bind(day, who, id).run();
    const cost = costOf(usage);
    if (cost > 0)
      for (const key of ["*", who])
        await env.DB.prepare("INSERT INTO spend (day, who, calls, cost) VALUES (?, ?, 1, ?) ON CONFLICT (day, who) DO UPDATE SET calls = calls + 1, cost = cost + excluded.cost").bind(day, key, cost).run();
    return new Response(reply, { status: res.status, headers: { "content-type": "application/json", ...cors(origin) } });
  },
};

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
