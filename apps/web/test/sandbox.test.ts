import assert from "node:assert/strict";
import { test } from "node:test";
import vm from "node:vm";
import { CSP, type Frame, MAX_OUTPUT, runJs, SANDBOX, sandboxDoc, toResult, workerSource } from "../src/sandbox.ts";
import { runTool } from "../src/tools.ts";
import { PROFILES } from "@beep/core";
import { tempDisk } from "./disk.ts";

// The real runner and worker scripts, run in Node's vm in place of the iframe and the Worker: page → runner → worker and
// back, over the same messages the browser uses. What vm can't show (opaque origin, CSP enforcement) is covered by the
// checks on the sandbox flags and the CSP string, and by the headless Chrome smoke test (test/sandbox-smoke.mjs).
function vmFrame(max?: number) {
  const log = { removed: false, posted: [] as unknown[], workers: 0 };
  let on: (data: unknown) => void = () => {};
  const blobs = new Map<string, string>();
  const parent = { postMessage: (m: unknown) => setImmediate(() => !log.removed && on(structuredClone(m))) };
  let handler: ((e: { source: unknown; data: unknown }) => void) | undefined;
  class FakeWorker {
    onmessage?: (e: { data: unknown }) => void;
    onerror?: unknown;
    g: Record<string, unknown>;
    constructor(url: string) {
      log.workers++;
      this.g = { console: {} };
      this.g.self = this.g;
      this.g.postMessage = (m: unknown) => setImmediate(() => !log.removed && this.onmessage?.({ data: structuredClone(m) }));
      vm.createContext(this.g);
      vm.runInContext(blobs.get(url)!, this.g);
    }
    postMessage(m: unknown) {
      setImmediate(() => (this.g.onmessage as ((e: { data: unknown }) => void) | null)?.({ data: m }));
    }
  }
  const g: Record<string, unknown> = {
    parent,
    addEventListener: (type: string, f: typeof handler) => type === "message" && (handler = f),
    Worker: FakeWorker,
    Blob: class { parts: string[]; constructor(parts: string[]) { this.parts = parts; } },
    URL: { createObjectURL: (b: { parts: string[] }) => (blobs.set(`blob:null/${blobs.size}`, b.parts.join("")), `blob:null/${blobs.size - 1}`) },
  };
  vm.createContext(g);
  const doc = sandboxDoc(max);
  vm.runInContext(/<script>([\s\S]*)<\/script>/.exec(doc)![1]!, g);
  const frame: Frame = {
    post: (m) => {
      log.posted.push(m);
      setImmediate(() => handler?.({ source: parent, data: structuredClone(m) }));
    },
    listen: (f) => void (on = f),
    remove: () => void (log.removed = true),
  };
  return { frame, log, send: (source: unknown, data: unknown) => handler?.({ source, data }) };
}

const run = (code: string, o: { timeoutMs?: number; max?: number } = {}) => {
  const v = vmFrame(o.max);
  return runJs(code, { frame: () => v.frame, ...o }).then((r) => ({ ...r, log: v.log }));
};

test("the iframe is sandboxed to scripts only: no same origin, so no IndexedDB or localStorage of Beep's", () => {
  assert.equal(SANDBOX, "allow-scripts");
  assert.doesNotMatch(SANDBOX, /same-origin|top-navigation|popups|forms|modals|downloads/);
});

test("the CSP blocks the network: nothing but inline, eval and blob: scripts", () => {
  const dirs = Object.fromEntries(CSP.split(";").map((d) => d.trim().split(/\s+/)).map(([k, ...v]) => [k, v]));
  assert.deepEqual(dirs["default-src"], ["'none'"]);
  assert.deepEqual(dirs["script-src"], ["'unsafe-inline'", "'unsafe-eval'", "blob:"]);
  // connect-src, worker-src and the rest fall back to default-src or script-src, so no other directive may open them.
  assert.deepEqual(Object.keys(dirs).sort(), ["default-src", "script-src"]);
  assert.doesNotMatch(CSP, /https?:|\*|'self'|data:/);
});

test("the iframe document puts the CSP before any script, and embeds the worker source intact", () => {
  const doc = sandboxDoc();
  const meta = doc.indexOf(`<meta http-equiv="Content-Security-Policy" content="${CSP}">`);
  assert.ok(meta > 0 && meta < doc.indexOf("<script>"));
  const script = /<script>([\s\S]*)<\/script>/.exec(doc)![1]!;
  assert.doesNotMatch(script, /<\/script/i);
  const embedded = /new Blob\(\[("(?:[^"\\]|\\.)*")\]/.exec(script)![1]!;
  assert.equal(JSON.parse(embedded), workerSource());
  // The blob URL stays alive: Safari's opaque-origin Workers fail to start when it's revoked right away.
  assert.doesNotMatch(script, /revokeObjectURL/);
});

test("node prints console output, or the last expression's value, through the sandbox", async () => {
  const r = await run("console.log('hi', {a: 1}); console.error('oops'); 6 * 7");
  assert.deepEqual([r.stdout, r.stderr, r.exitCode], ["hi {\"a\":1}\noops\n", "", 0]);
  assert.deepEqual(r.log.posted, [{ code: "console.log('hi', {a: 1}); console.error('oops'); 6 * 7" }]);
  assert.equal(r.log.removed, true);
  assert.equal((await run("[1, 2].map(x => x * 2)")).stdout, "[2,4]\n");
  assert.equal((await run("Promise.resolve('later')")).stdout, "later\n");
  assert.equal((await run("undefined")).stdout, "");
});

test("errors come back on stderr with exit code 1", async () => {
  const r = await run("console.log('before'); null.x");
  assert.equal(r.stdout, "before\n");
  assert.match(r.stderr, /TypeError/);
  assert.equal(r.exitCode, 1);
  assert.match((await run("syntax error here")).stderr, /SyntaxError/);
});

test("the network calls say they're off, even before the CSP gets a say", async () => {
  for (const call of ["fetch('https://example.com')", "new XMLHttpRequest()", "new WebSocket('wss://x')", "importScripts('https://x/y.js')"]) {
    const r = await run(call);
    assert.equal(r.exitCode, 1, call);
    assert.match(r.stderr, /is off here|not a constructor/, call);
  }
});

test("output is cut at the cap, in the sandbox and again on the page", async () => {
  const r = await run("for (let i = 0; i < 1000; i++) console.log('x'.repeat(50))", { max: 1_000 });
  assert.ok(r.stdout.length <= 1_001, `${r.stdout.length}`);
  assert.match(r.stderr, /output cut at 1000 characters/);
  assert.equal(r.exitCode, 0);
  // A forged message can't flood the page either.
  const big = toResult({ type: "done", out: ["y".repeat(MAX_OUTPUT * 2), "more"], value: "z".repeat(MAX_OUTPUT * 2) });
  assert.equal(big.stdout.length, MAX_OUTPUT + 1);
  assert.match(big.stderr, /output cut/);
  assert.equal(toResult({ value: "v".repeat(10) }, 4).stdout, "vvvv\n");
  assert.deepEqual(toResult({ out: "not a list", error: { toString: () => "e" } }), { stdout: "", stderr: "e\n", exitCode: 1 });
});

test("a run that doesn't finish is stopped at the timeout and its sandbox removed", async () => {
  const r = await run("new Promise(() => {})", { timeoutMs: 50 });
  assert.deepEqual([r.stdout, r.stderr, r.exitCode], ["", "node: stopped after 0.05 seconds\n", 1]);
  assert.equal(r.log.removed, true);
});

test("a sandbox that never says ready gets no code, and times out as not started", async () => {
  const posted: unknown[] = [];
  let removed = false;
  let on: (d: unknown) => void = () => {};
  const frame: Frame = { post: (m) => posted.push(m), listen: (f) => void (on = f), remove: () => void (removed = true) };
  const p = runJs("1", { frame: () => frame, timeoutMs: 30 });
  on({ type: "done", out: ["forged before ready"] }); // ignored: no code was sent yet
  on(null);
  on("junk");
  const r = await p;
  assert.deepEqual([r.stderr, r.exitCode, posted, removed], ["node: the sandbox didn't start (this browser may block it)\n", 1, [], true]);
});

test("each run gets its own sandbox, so one run can't leave anything for the next", async () => {
  await run("globalThis.leftover = 'secret'");
  assert.equal((await run("typeof leftover")).stdout, "undefined\n");
});

test("without a browser, node says there's no sandbox, and no frame factory means no fallback to the page", async () => {
  assert.deepEqual(await runJs("1"), { stdout: "", stderr: "node: no JavaScript sandbox here\n", exitCode: 1 });
  const thrown = await runJs("1", { frame: () => { throw new Error("blocked"); } });
  assert.match(thrown.stderr, /no JavaScript sandbox here: blocked/);
  const store = new Map<string, string>();
  const r = await runTool("bash", { command: "node -e 'console.log(1)'" }, {
    history: [], profile: PROFILES.claude, disk: tempDisk(),
    store: { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => void store.set(k, v) },
  });
  assert.match(r.output, /no JavaScript sandbox here/);
});
