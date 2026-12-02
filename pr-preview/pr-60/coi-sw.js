// Cross-origin isolation for Real Node (WebContainer needs SharedArrayBuffer), after coi-serviceworker
// (github.com/gzuidhof/coi-serviceworker). GitHub Pages can't set headers, so this worker adds COOP and COEP to the
// app's own responses. The page registers it only while Settings → Real Node is on, and unregisters it when that's
// turned off (isolation.ts). ?coep=credentialless (Chromium, Firefox) or ?coep=require-corp (Safari, which has no
// credentialless) picks the embedder policy.
//
// Only same-origin GETs inside this worker's own folder get headers; other sites' requests go straight to the network
// untouched. Deploys nested under it (pr-preview/) are left alone: they register their own worker if they want one.

self.coi = {
  /** The COEP value this worker was registered with. */
  coepOf(workerUrl) {
    return new URL(workerUrl).searchParams.get("coep") === "require-corp" ? "require-corp" : "credentialless";
  },
  /** Whether a request gets the headers: a same-origin GET under `scope`, not inside pr-preview/. */
  handles(request, scope) {
    if (request.method !== "GET" || !request.url.startsWith(scope)) return false;
    // Chrome throws on these from DevTools: leave them to the network.
    if (request.cache === "only-if-cached" && request.mode !== "same-origin") return false;
    return !request.url.slice(scope.length).startsWith("pr-preview/");
  },
  /** A copy of the response with COOP and COEP added; opaque and error responses go back as they are. */
  isolate(response, coep) {
    if (response.status === 0 || response.type === "opaque" || response.type === "opaqueredirect") return response;
    const headers = new Headers(response.headers);
    headers.set("Cross-Origin-Opener-Policy", "same-origin");
    headers.set("Cross-Origin-Embedder-Policy", coep);
    headers.set("Cross-Origin-Resource-Policy", "same-origin");
    // 101, 204, 205 and 304 can't carry a body.
    const body = [101, 204, 205, 304].includes(response.status) ? null : response.body;
    return new Response(body, { status: response.status, statusText: response.statusText, headers });
  },
};

const coep = self.coi.coepOf(self.location.href);

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));
self.addEventListener("fetch", (event) => {
  if (!self.coi.handles(event.request, self.registration.scope)) return;
  event.respondWith(fetch(event.request).then((response) => self.coi.isolate(response, coep)));
});
