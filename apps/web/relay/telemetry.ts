// A Cloudflare Worker that keeps the web chat's anonymous crash and usage reports (src/telemetry.ts) in a D1 table.
// It stores the event as sent plus the time it arrived; no IP address, no cookies, no headers.
//
// Deployed as beep-telemetry on kealjones' Cloudflare (D1 database beep-telemetry). To deploy your own, from
// apps/web/relay/telemetry: `npx wrangler d1 create beep-telemetry` (put its id in wrangler.toml),
// `npx wrangler d1 execute beep-telemetry --remote --file schema.sql`, `npx wrangler deploy`, then point
// VITE_TELEMETRY_URL in .github/workflows/pages.yml and pr-preview.yml at https://beep-telemetry.<subdomain>.workers.dev/e.
// Read them with SQL, e.g.:
//   npx wrangler d1 execute beep-telemetry --remote --command "SELECT event, json_extract(data,'$.shape'), count(*) FROM events GROUP BY 1, 2 ORDER BY 3 DESC"

interface D1 {
  prepare(sql: string): { bind(...values: unknown[]): { run(): Promise<unknown> } };
}

const MAX_BYTES = 8192;
const CORS = { "access-control-allow-origin": "*", "access-control-allow-methods": "POST, OPTIONS", "access-control-max-age": "86400" };

export default {
  async fetch(request: Request, env: { DB: D1 }): Promise<Response> {
    if (new URL(request.url).pathname !== "/e") return new Response("Not found", { status: 404, headers: CORS });
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
    if (request.method !== "POST") return new Response("Method not allowed", { status: 405, headers: CORS });
    const text = await request.text();
    if (text.length > MAX_BYTES) return new Response("Too large", { status: 413, headers: CORS });
    let event: { event?: unknown };
    try {
      event = JSON.parse(text);
    } catch {
      return new Response("Not JSON", { status: 400, headers: CORS });
    }
    if (typeof event?.event !== "string" || !/^[a-z_]{1,32}$/.test(event.event)) return new Response("No event name", { status: 400, headers: CORS });
    await env.DB.prepare("INSERT INTO events (received, event, data) VALUES (?, ?, ?)").bind(Date.now(), event.event, text).run();
    return new Response(null, { status: 204, headers: CORS });
  },
};
