// A Cloudflare Worker that counts page views on kealjones.com and Beep (site-views), with where each came from:
// the referring site, and Cloudflare's country, region, city and network name for the visitor (an office network
// shows as its company). Visitors are a hash of IP, browser and day; the IP itself is never stored. Bots are skipped.
//
// Deployed as site-views on kealjones' Cloudflare (D1 database site-views; schema in views/schema.sql). The pages
// send `navigator.sendBeacon("https://site-views.kealjones.workers.dev/v", JSON.stringify({ site, path, ref }))`.

import { VIEW_ORIGINS, VIEWS_PER_DAY, viewRow } from "./views-rules.ts";

interface D1 {
  prepare(sql: string): { bind(...values: unknown[]): { run(): Promise<unknown>; first<T>(): Promise<T | null> } };
}
interface Env {
  DB: D1;
}
type Cf = { country?: string; region?: string; city?: string; asOrganization?: string; asn?: number };

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const origin = request.headers.get("origin") ?? "";
    if (new URL(request.url).pathname !== "/v" || request.method !== "POST" || !VIEW_ORIGINS.includes(origin)) return new Response(null, { status: 404 });
    const text = await request.text();
    let body: unknown;
    try {
      body = text.length < 2000 ? JSON.parse(text) : undefined;
    } catch {
      body = undefined;
    }
    const ua = request.headers.get("user-agent") ?? "";
    const row = viewRow(body, ua);
    const headers = { "access-control-allow-origin": origin };
    if (!row) return new Response(null, { status: 204, headers });
    const now = new Date();
    const day = now.toISOString().slice(0, 10);
    const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${day}|${request.headers.get("cf-connecting-ip") ?? ""}|${ua}`));
    const who = [...new Uint8Array(hash).slice(0, 12)].map((b) => b.toString(16).padStart(2, "0")).join("");
    const seen = await env.DB.prepare("SELECT COUNT(*) AS n FROM views WHERE day = ? AND who = ?").bind(day, who).first<{ n: number }>();
    if ((seen?.n ?? 0) >= VIEWS_PER_DAY) return new Response(null, { status: 204, headers });
    const cf = ((request as unknown as { cf?: Cf }).cf ?? {}) as Cf;
    await env.DB.prepare("INSERT INTO views (at, day, site, path, referrer, who, country, region, city, org, asn, device, browser) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .bind(now.toISOString(), day, row.site, row.path, row.referrer, who, cf.country ?? "", cf.region ?? "", cf.city ?? "", cf.asOrganization ?? "", cf.asn ?? null, row.device, row.browser)
      .run();
    return new Response(null, { status: 204, headers });
  },
};
