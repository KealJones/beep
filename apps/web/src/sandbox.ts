// node's sandbox. Code runs in a Worker started by a sandboxed iframe (allow-scripts, no allow-same-origin), so it gets
// an opaque origin: no IndexedDB, localStorage, cookies or caches of Beep's, which keep /home, /repos, packets and keys.
// The iframe's CSP blocks every network request (fetch, import("https://…"), importScripts, WebSocket), and a blob:
// Worker inherits that CSP, nested Workers too. The page and the iframe talk only by postMessage: the code goes in,
// output comes out. A run gets a fresh iframe, and removing it kills the Worker, which is how the timeout stops a loop.

export type Result = { stdout: string; stderr: string; exitCode: number };

/** The iframe's sandbox flags. Never add allow-same-origin: with it, the code could open Beep's IndexedDB. */
export const SANDBOX = "allow-scripts";
/** The iframe document's CSP: inline runner, eval for the code, blob: for its Worker. Nothing else loads or connects. */
export const CSP = "default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' blob:";
export const TIMEOUT_MS = 10_000;
/** Most characters of output kept from one run (about 25K tokens). */
export const MAX_OUTPUT = 100_000;

/**
 * What runs in the Worker. Output is collected up to `max` characters and sent once, when the code (and the promise it
 * returns, if any) has finished. The network stubs only make the error clearer; the CSP is what blocks the network.
 */
export function workerSource(max = MAX_OUTPUT) {
  return `"use strict";
const post = self.postMessage.bind(self);
for (const k of ["fetch", "XMLHttpRequest", "WebSocket", "EventSource", "importScripts"]) self[k] = () => { throw new Error(k + " is off here"); };
const MAX = ${max};
const out = [];
let size = 0, cut = false;
const show = (v) => { if (typeof v === "string") return v; try { const j = JSON.stringify(v); return j === undefined ? String(v) : j; } catch { try { return String(v); } catch { return "[unprintable]"; } } };
console.log = console.info = console.warn = console.error = console.debug = (...a) => {
  if (cut) return;
  let line = a.map(show).join(" ");
  if (size + line.length > MAX) { line = line.slice(0, Math.max(0, MAX - size)); cut = true; }
  size += line.length + 1;
  out.push(line);
};
self.onmessage = async (e) => {
  self.onmessage = null;
  try {
    const value = await (0, eval)(String(e.data));
    post({ type: "done", out, cut, value: value === undefined ? undefined : show(value).slice(0, MAX) });
  } catch (err) {
    post({ type: "done", out, cut, error: show(err && err.stack || err).slice(0, MAX) });
  }
};`;
}

/**
 * The iframe's document: the CSP first, then a runner that takes one message from the page, starts the Worker with the
 * code and passes the Worker's result back. The blob URL isn't revoked: Safari's opaque-origin Workers fail to start
 * when it is, and the URL goes away with the iframe.
 */
export function sandboxDoc(max = MAX_OUTPUT) {
  const worker = JSON.stringify(workerSource(max)).replace(/</g, "\\u003c");
  return `<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="${CSP}"><script>
let started = false;
const done = (error) => parent.postMessage({ type: "done", out: [], error }, "*");
addEventListener("message", (e) => {
  if (e.source !== parent || started) return;
  started = true;
  let w;
  try { w = new Worker(URL.createObjectURL(new Blob([${worker}], { type: "text/javascript" }))); }
  catch (err) { return done("node: the sandbox couldn't start a Worker: " + err); }
  w.onmessage = (m) => parent.postMessage(m.data, "*");
  w.onerror = (ev) => { ev.preventDefault(); done(String(ev.message || "node: the sandbox's Worker failed")); };
  w.postMessage(String(e.data && e.data.code));
});
parent.postMessage({ type: "ready" }, "*");
</script></head><body></body></html>`;
}

/** One sandbox: a hidden iframe in the browser, a fake in tests. */
export interface Frame {
  /** Sends a message into the sandbox. */
  post(message: unknown): void;
  /** Called with each message the sandbox sends (and only those). */
  listen(on: (data: unknown) => void): void;
  /** Takes the sandbox down, stopping anything still running in it. */
  remove(): void;
}

export function iframeFrame(): Frame {
  const iframe = document.createElement("iframe");
  iframe.setAttribute("sandbox", SANDBOX);
  iframe.setAttribute("aria-hidden", "true");
  iframe.tabIndex = -1;
  iframe.style.display = "none";
  iframe.srcdoc = sandboxDoc();
  let on: (data: unknown) => void = () => {};
  const onMessage = (e: MessageEvent) => {
    if (e.source && e.source === iframe.contentWindow) on(e.data);
  };
  addEventListener("message", onMessage);
  document.body.append(iframe);
  return {
    post: (m) => iframe.contentWindow?.postMessage(m, "*"),
    listen: (f) => void (on = f),
    remove: () => {
      removeEventListener("message", onMessage);
      iframe.remove();
    },
  };
}

const clip = (s: string, max: number) => (s.length > max ? s.slice(0, max) : s);

/** The sandbox's final message as a shell result. Everything in it is the code's to forge, so it's read as plain text. */
export function toResult(data: unknown, max = MAX_OUTPUT): Result {
  const d = (data ?? {}) as { out?: unknown; value?: unknown; error?: unknown; cut?: unknown };
  const lines: string[] = [];
  let size = 0;
  let cut = Boolean(d.cut);
  for (const l of Array.isArray(d.out) ? d.out : []) {
    const line = clip(String(l), max - size);
    lines.push(line);
    size += line.length + 1;
    if (size > max) {
      cut = true;
      break;
    }
  }
  if (d.value !== undefined && !lines.length) lines.push(clip(String(d.value), max));
  const stdout = lines.length ? lines.join("\n") + "\n" : "";
  const notes = [d.error !== undefined ? clip(String(d.error), max) : "", cut ? `node: output cut at ${max} characters` : ""].filter(Boolean);
  return { stdout, stderr: notes.length ? notes.join("\n") + "\n" : "", exitCode: d.error !== undefined ? 1 : 0 };
}

/** Runs JavaScript walled off from Beep's storage and the network, for 10 seconds at most. */
export function runJs(code: string, o: { frame?: () => Frame; timeoutMs?: number; max?: number } = {}): Promise<Result> {
  const make = o.frame ?? (typeof document === "undefined" || typeof Worker === "undefined" ? null : iframeFrame);
  if (!make) return Promise.resolve({ stdout: "", stderr: "node: no JavaScript sandbox here\n", exitCode: 1 });
  const ms = o.timeoutMs ?? TIMEOUT_MS;
  return new Promise((resolve) => {
    let ready = false;
    let over = false;
    let frame: Frame;
    const finish = (r: Result) => {
      if (over) return;
      over = true;
      clearTimeout(timer);
      frame.remove();
      resolve(r);
    };
    const timer = setTimeout(
      () => finish({ stdout: "", stderr: ready ? `node: stopped after ${ms / 1000} seconds\n` : "node: the sandbox didn't start (this browser may block it)\n", exitCode: 1 }),
      ms,
    );
    try {
      frame = make();
    } catch (e) {
      frame = { post() {}, listen() {}, remove() {} };
      return finish({ stdout: "", stderr: `node: no JavaScript sandbox here: ${(e as Error)?.message ?? e}\n`, exitCode: 1 });
    }
    frame.listen((data) => {
      const type = (data as { type?: unknown } | null)?.type;
      if (type === "ready" && !ready) {
        ready = true;
        frame.post({ code });
      } else if (type === "done" && ready) finish(toResult(data, o.max));
    });
  });
}
