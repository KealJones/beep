/**
 * node's Worker: the code it runs (WORKER_SRC) and the page's side of the conversation (drive). The program has the
 * Worker's own fetch and the shell's files (nodefs.ts); this file only runs it, streams its output and waits for it to
 * finish, the way Node waits for timers, callbacks and requests before it exits.
 */

import type { Snapshot } from "./nodefs.ts";

export type Result = { stdout: string; stderr: string; exitCode: number };

/** What the Worker runs: plain code (eval'd, its last value printed) or a linked module (esm.ts) after its setup code. */
export type Job = { code: string } | { pre: string; main: string; snap?: Snapshot };

/** The bits of a Worker drive uses (a browser Worker, or Node's worker_threads in tests). */
export interface WorkerLike {
  postMessage(m: unknown): void;
  onmessage: ((e: { data: unknown }) => void) | null;
  terminate(): void;
}

export type OnFs = (op: string, args: unknown[]) => Promise<unknown>;

export const WORKER_SRC = `
const _setTimeout = setTimeout, _clearTimeout = clearTimeout, _setInterval = setInterval, _clearInterval = clearInterval;
const post = (m) => postMessage(m);
const show = (v) => typeof v === "string" ? v : v instanceof Error ? String(v.stack || v) : (() => { try { return JSON.stringify(v); } catch { return String(v); } })();
const write = (stream) => (...a) => post({ log: a.map(show).join(" "), stream });
console.log = console.info = console.debug = console.dir = write("out");
console.warn = console.error = console.trace = write("err");

// What's still going: timers, fs calls waiting on the page, and fetches (with their bodies).
const timers = new Set();
let requests = 0;
// Timers are Node-like Timeout objects: unref() stops one from keeping the run alive; Number(t) is the browser's id.
class Timeout {
  constructor(id, again) { this.id = id; this.again = again; this.live = true; timers.add(id); }
  unref() { timers.delete(this.id); this.live = false; return this; }
  ref() { if (!this.live) { this.live = true; timers.add(this.id); } return this; }
  hasRef() { return this.live; }
  refresh() { return this; }
  [Symbol.toPrimitive]() { return typeof this.id === "number" ? this.id : 0; }
  toJSON() { return "Timeout"; }
}
const idOf = (t) => (t && typeof t === "object" ? t.id : t);
self.setTimeout = (f, ms, ...a) => { let t; const id = _setTimeout(() => { timers.delete(id); typeof f === "function" ? f(...a) : (0, eval)(String(f)); }, ms); t = new Timeout(id); return t; };
self.clearTimeout = (t) => { timers.delete(idOf(t)); _clearTimeout(idOf(t)); };
self.setInterval = (f, ms, ...a) => new Timeout(_setInterval(() => (typeof f === "function" ? f(...a) : (0, eval)(String(f))), ms));
self.clearInterval = (t) => { timers.delete(idOf(t)); _clearInterval(idOf(t)); };
const counted = (f) => function (...a) { requests++; let p; try { p = f.apply(this, a); } catch (e) { requests--; throw e; } return Promise.resolve(p).finally(() => { requests--; }); };
if (typeof self.fetch === "function") self.fetch = counted(self.fetch.bind(self));
if (typeof Response === "function") for (const k of ["text", "json", "arrayBuffer", "blob", "formData", "bytes"]) if (Response.prototype[k]) Response.prototype[k] = counted(Response.prototype[k]);

// node:fs (nodefs.ts): async calls ask the page and wait for the answer; sync changes just tell it.
const pending = new Map();
let nextId = 0;
self.__beep_fs = (op, args) => new Promise((ok, no) => { const id = ++nextId; pending.set(id, { ok, no }); post({ fs: id, op, args }); });
self.__beep_fsSync = (op, args) => post({ fsSync: op, args });

// Like Node: an uncaught error or rejection ends the run; process.exit() ends it with its code.
let failed = null, exitCode = null;
// node --test (toolchain/testapi.ts) takes errors thrown while a test runs: they fail that test, not the run.
const crash = (err) => { if (err && err.isExit) exitCode ??= err.exitCode; else if (!(self.__beep_onCrash && self.__beep_onCrash(err))) failed ??= err ?? new Error("unknown error"); };
self.addEventListener("error", (e) => { e.preventDefault(); crash(e.error ?? e.message); });
self.addEventListener("unhandledrejection", (e) => { e.preventDefault(); crash(e.reason); });
const busy = () => timers.size + pending.size + requests + (self.__beep_holds ? self.__beep_holds.size : 0) > 0;
const tick = (ms) => new Promise((r) => _setTimeout(r, ms));

self.onmessage = async (e) => {
  const d = e.data;
  if (d && d.fsReply) {
    const p = pending.get(d.fsReply);
    pending.delete(d.fsReply);
    if (p) d.error ? p.no(Object.assign(new Error(d.error.message), d.error)) : p.ok(d.value);
    return;
  }
  let value;
  try {
    if (d.snap) self.__beep_snap = d.snap;
    if (typeof d.code === "string") value = await (0, eval)(d.code);
    else {
      if (d.pre) await (0, eval)("(async () => {\\n" + d.pre + "\\n})()");
      await import(d.main);
    }
  } catch (err) {
    crash(err);
  }
  // Wait for whatever the program left running, then one more turn for what its last callback started.
  for (;;) {
    await tick(0);
    if (failed || exitCode !== null) break;
    if (busy()) { await tick(5); continue; }
    await tick(0);
    if (!busy()) break;
  }
  const code = exitCode ?? (failed ? 1 : Number(self.process && self.process.exitCode) || 0);
  post({ done: true, value: value === undefined ? undefined : show(value), error: failed ? show(failed) : undefined, exit: code });
};`;

/**
 * Runs `job` on `worker` and answers its fs calls with `onFs`, in the order they come (sync changes included), so
 * every change has landed before this resolves. Gives up after `ms`, keeping the output so far.
 */
export function drive(worker: WorkerLike, job: Job, ms: number, onFs?: OnFs): Promise<Result> {
  const out: string[] = [];
  const err: string[] = [];
  let chain: Promise<void> = Promise.resolve();
  let over = false;
  const send = (m: unknown) => {
    try {
      worker.postMessage(m);
    } catch {
      // Already stopped.
    }
  };
  return new Promise((done) => {
    const finish = async (d: { value?: string; error?: string; exit?: number } | null) => {
      if (over) return;
      over = true;
      clearTimeout(timer);
      await chain;
      worker.terminate();
      if (!d) err.push(`node: stopped after ${ms / 1000} seconds (something was still running: a timer, a request or a loop)`);
      else if (d.error) err.push(d.error);
      if (d?.value !== undefined && !out.length && !err.length) out.push(d.value);
      done({ stdout: out.length ? out.join("\n") + "\n" : "", stderr: err.length ? err.join("\n") + "\n" : "", exitCode: d ? (d.exit ?? (d.error ? 1 : 0)) : 1 });
    };
    const timer = setTimeout(() => void finish(null), ms);
    worker.onmessage = (e) => {
      if (over) return;
      const d = e.data as Record<string, unknown>;
      if ("log" in d) (d.stream === "err" ? err : out).push(String(d.log));
      else if ("fs" in d || "fsSync" in d) {
        const op = String(d.op ?? d.fsSync);
        const args = d.args as unknown[];
        chain = chain.then(async () => {
          try {
            if (!onFs) throw Object.assign(new Error("fs isn't available here"), { code: "ENOSYS" });
            const value = await onFs(op, args);
            if ("fs" in d) send({ fsReply: d.fs, value });
          } catch (e) {
            const x = e as Error & { code?: string; syscall?: string; path?: string };
            if ("fs" in d) send({ fsReply: d.fs, error: { message: x.message, code: x.code, syscall: x.syscall, path: x.path } });
            else err.push(`node: a sync ${op} didn't reach the shell's files: ${x.message}`);
          }
        });
      } else if (d.done) void finish(d as { value?: string; error?: string; exit?: number });
    };
    send(job);
  });
}
