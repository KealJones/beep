// A Cloudflare Worker that lets the web chat call Workers AI. Cloudflare's API doesn't answer browser preflight
// requests, so a page can't call it directly. This passes chat-completions calls through unchanged, with your own
// API token, and adds the CORS headers. It forwards nothing else and keeps nothing.
//
// Deploy it to your own Cloudflare account:
//   npx wrangler deploy apps/web/relay/workers-ai.ts --name beep-relay --compatibility-date 2026-11-30
// Then in Beep's settings pick Cloudflare Workers AI and set the base URL to
//   https://beep-relay.<your subdomain>.workers.dev/client/v4/accounts/<account id>/ai/v1
// with a Workers AI API token as the key.

const PATH = /^\/client\/v4\/accounts\/[0-9a-f]{32}\/ai\/v1\/chat\/completions$/;
const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "POST, OPTIONS",
  "access-control-allow-headers": "authorization, content-type",
  "access-control-max-age": "86400",
};

export default {
  async fetch(request: Request, _env?: unknown, _ctx?: unknown, doFetch: typeof fetch = fetch): Promise<Response> {
    const url = new URL(request.url);
    if (!PATH.test(url.pathname)) return new Response("Not found", { status: 404, headers: CORS });
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
    if (request.method !== "POST") return new Response("Method not allowed", { status: 405, headers: CORS });
    const res = await doFetch(`https://api.cloudflare.com${url.pathname}`, {
      method: "POST",
      headers: { authorization: request.headers.get("authorization") ?? "", "content-type": "application/json" },
      body: await request.text(),
    });
    return new Response(res.body, { status: res.status, headers: { ...CORS, "content-type": res.headers.get("content-type") ?? "application/json" } });
  },
};
