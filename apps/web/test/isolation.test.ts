import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import vm from "node:vm";
import { browserRealNode, COEP_KEY, plan, REAL_NODE_KEY, realNodeState, type Boot } from "../src/isolation.ts";

const boot = (over: Partial<Boot> = {}): Boot => ({ on: true, isolated: false, canSw: true, controlled: false, tries: 0, coep: "credentialless", ...over });

test("page load: off undoes the worker (reloading only if it ran this page); on registers it and reloads once", () => {
  assert.deepEqual(plan(boot({ on: false })), { do: "unregister", reload: false });
  assert.deepEqual(plan(boot({ on: false, controlled: true, isolated: true })), { do: "unregister", reload: true });
  assert.deepEqual(plan(boot({ isolated: true, controlled: true })), { do: "nothing" });
  assert.deepEqual(plan(boot()), { do: "register", coep: "credentialless" });
  assert.deepEqual(plan(boot({ coep: "require-corp" })), { do: "register", coep: "require-corp" });
});

test("page load: a browser that ignores credentialless (Safari) gets require-corp; no loops", () => {
  assert.deepEqual(plan(boot({ controlled: true, tries: 1 })), { do: "register", coep: "require-corp" });
  assert.equal(plan(boot({ controlled: true, coep: "require-corp", tries: 1 })).do, "give-up");
  assert.equal(plan(boot({ tries: 2 })).do, "give-up");
  assert.match((plan(boot({ canSw: false })) as { problem: string }).problem, /service workers/);
});

test("the shell's real Node: off, on without isolation, and on with it (booting with the worker's COEP)", async () => {
  const store = new Map<string, string>();
  const get = { getItem: (k: string) => store.get(k) ?? null };
  assert.match((browserRealNode(get) as { off: string }).off, /^real Node is off\./);
  assert.match((browserRealNode(undefined) as { off: string }).off, /^real Node is off\./);
  store.set(REAL_NODE_KEY, "on");
  assert.match((browserRealNode(get) as { off: string }).off, /isn't cross-origin isolated/);
  assert.equal(realNodeState(get), "On after a reload.");
  const g = globalThis as { crossOriginIsolated?: boolean };
  g.crossOriginIsolated = true;
  try {
    store.set(COEP_KEY, "require-corp");
    let asked = "";
    const rn = browserRealNode(get, async (coep) => ((asked = coep), {} as never));
    assert.ok("box" in rn);
    await rn.box();
    assert.equal(asked, "require-corp");
    assert.equal(realNodeState(get), "On for this page.");
    store.delete(REAL_NODE_KEY);
    assert.equal(realNodeState(get), "Off after a reload.");
  } finally {
    delete g.crossOriginIsolated;
  }
});

/** The service worker in a sandbox with a fake `self`, as a browser would run it. */
function loadWorker(query = "?coep=credentialless") {
  const listeners: Record<string, (e: unknown) => void> = {};
  const fetched: Request[] = [];
  const self: Record<string, unknown> = {
    location: { href: `https://kealjones.com/beep/coi-sw.js${query}` },
    registration: { scope: "https://kealjones.com/beep/" },
    addEventListener: (type: string, f: (e: unknown) => void) => (listeners[type] = f),
    skipWaiting: () => {},
    clients: { claim: async () => {} },
  };
  const fetch = async (r: Request) => (fetched.push(r), new Response("<!doctype html>", { status: 200, headers: { "content-type": "text/html" } }));
  vm.runInNewContext(fs.readFileSync(new URL("../public/coi-sw.js", import.meta.url), "utf8"), { self, URL, Headers, Response, fetch });
  const coi = self.coi as {
    handles(r: Request, scope: string): boolean;
    isolate(r: Response, coep: string): Response;
    coepOf(url: string): string;
  };
  /** What the worker answers for a request, or null when it leaves it to the network. */
  const onFetch = async (url: string, init?: RequestInit) => {
    const answer: { p?: Promise<Response> } = {};
    listeners.fetch!({ request: new Request(url, init), respondWith: (p: Promise<Response>) => (answer.p = p) });
    return answer.p ? await answer.p : null;
  };
  return { coi, onFetch, fetched, listeners };
}

test("service worker: the app's own pages get COOP and COEP; other sites, other deploys and writes don't", async () => {
  const { onFetch, fetched } = loadWorker();
  const page = await onFetch("https://kealjones.com/beep/");
  assert.equal(page!.headers.get("cross-origin-opener-policy"), "same-origin");
  assert.equal(page!.headers.get("cross-origin-embedder-policy"), "credentialless");
  assert.equal(page!.headers.get("cross-origin-resource-policy"), "same-origin");
  assert.equal(page!.headers.get("content-type"), "text/html");
  assert.equal(await page!.text(), "<!doctype html>");
  assert.equal(fetched.length, 1);
  assert.ok(await onFetch("https://kealjones.com/beep/assets/index-abc.js"));
  for (const url of ["https://api.anthropic.com/v1/messages", "https://cdn.jsdelivr.net/gh/KealJones/tilde@v0.2.0/src/index.js", "https://kealjones.com/other/", "https://kealjones.com/beep/pr-preview/pr-12/"])
    assert.equal(await onFetch(url), null, url);
  assert.equal(await onFetch("https://kealjones.com/beep/x", { method: "POST", body: "x" }), null);
});

test("service worker: require-corp from the query; opaque and bodiless responses pass through safely", () => {
  const { coi } = loadWorker("?coep=require-corp");
  assert.equal(coi.coepOf("https://x/coi-sw.js?coep=require-corp"), "require-corp");
  assert.equal(coi.coepOf("https://x/coi-sw.js"), "credentialless");
  const opaque = { status: 0, type: "opaque" } as Response;
  assert.equal(coi.isolate(opaque, "require-corp"), opaque);
  const empty = coi.isolate(new Response(null, { status: 204 }), "require-corp");
  assert.equal(empty.status, 204);
  assert.equal(empty.headers.get("cross-origin-embedder-policy"), "require-corp");
  const notModified = coi.isolate(new Response(null, { status: 304 }), "credentialless");
  assert.equal(notModified.status, 304);
});
