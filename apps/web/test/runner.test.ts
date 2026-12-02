import assert from "node:assert/strict";
import { test } from "node:test";
import { Worker } from "node:worker_threads";
import { fsShim, type Snapshot } from "../src/nodefs.ts";
import { drive, WORKER_SRC, type Job, type OnFs, type WorkerLike } from "../src/runner.ts";

// WORKER_SRC as it ships, in a Node worker thread dressed up as a browser Worker (self, postMessage, events).
const PRELUDE = `
const { parentPort } = require("node:worker_threads");
globalThis.self = globalThis;
globalThis.postMessage = (m) => parentPort.postMessage(m);
const listeners = {};
globalThis.addEventListener = (type, f) => (listeners[type] ??= []).push(f);
process.on("unhandledRejection", (reason) => { for (const f of listeners.unhandledrejection ?? []) f({ reason, preventDefault() {} }); });
process.on("uncaughtException", (error) => { for (const f of listeners.error ?? []) f({ error, message: String(error), preventDefault() {} }); });
parentPort.on("message", (data) => self.onmessage({ data }));
`;

function nodeWorker(): WorkerLike {
  const w = new Worker(PRELUDE + WORKER_SRC, { eval: true });
  const like: WorkerLike = {
    postMessage: (m) => w.postMessage(m),
    onmessage: null,
    terminate: () => void w.terminate(),
  };
  w.on("message", (data) => like.onmessage?.({ data }));
  return like;
}

const run = (job: Job, ms = 5000, onFs?: OnFs) => drive(nodeWorker(), job, ms, onFs);
const dataUrl = (src: string) => "data:text/javascript;base64," + Buffer.from(src).toString("base64");

test("plain code prints its output, or its last value when there's none", async () => {
  assert.deepEqual(await run({ code: "console.log('hi', 1 + 1)" }), { stdout: "hi 2\n", stderr: "", exitCode: 0 });
  assert.deepEqual(await run({ code: "6 * 7" }), { stdout: "42\n", stderr: "", exitCode: 0 });
  const err = await run({ code: "console.error('careful'); throw new Error('boom')" });
  assert.equal(err.exitCode, 1);
  assert.match(err.stderr, /^careful\nError: boom/);
});

test("waits for timers, promises and callbacks the top level left running", async () => {
  const r = await run({ code: "setTimeout(() => console.log('later'), 50); Promise.resolve().then(() => setTimeout(() => console.log('chained'), 20)); console.log('first')" });
  assert.equal(r.stdout, "first\nchained\nlater\n");
  const interval = await run({ code: "let n = 0; const t = setInterval(() => { console.log(++n); if (n === 3) clearInterval(t); }, 5);" });
  assert.equal(interval.stdout, "1\n2\n3\n");
});

test("an error or process.exit in a callback ends the run like Node", async () => {
  const thrown = await run({ code: "setTimeout(() => { throw new Error('late boom'); }, 10); setTimeout(() => console.log('never'), 500);" });
  assert.equal(thrown.exitCode, 1);
  assert.match(thrown.stderr, /late boom/);
  assert.equal(thrown.stdout, "");
  const exited = await run({ code: "setTimeout(() => { console.log('bye'); throw Object.assign(new Error('exit'), { isExit: true, exitCode: 3 }); }, 10);" });
  assert.deepEqual(exited, { stdout: "bye\n", stderr: "", exitCode: 3 });
  const rejected = await run({ code: "Promise.reject(new Error('nobody caught me')); 1" });
  assert.equal(rejected.exitCode, 1);
  assert.match(rejected.stderr, /nobody caught me/);
});

test("a run that never settles stops at the timeout and keeps its output", async () => {
  const r = await run({ code: "console.log('started'); setInterval(() => {}, 10);" }, 300);
  assert.equal(r.stdout, "started\n");
  assert.match(r.stderr, /stopped after 0\.3 seconds/);
  assert.equal(r.exitCode, 1);
});

const snap: Snapshot = {
  cwd: "/home",
  roots: ["/home"],
  cut: false,
  entries: {
    "/": { dir: true, mode: 0o755, mtimeMs: 0 },
    "/home": { dir: true, names: ["a.txt"], mode: 0o755, mtimeMs: 0 },
    "/home/a.txt": { size: 3, mode: 0o644, mtimeMs: 0, data: new TextEncoder().encode("abc") },
  },
};

test("fs callbacks print, and sync writes land on the page before the run ends, in order with async calls", async () => {
  const fsUrl = dataUrl(fsShim());
  const calls: string[] = [];
  const onFs: OnFs = async (op, args) => {
    calls.push(`${op} ${args[0]}${args[1] instanceof Uint8Array ? " " + new TextDecoder().decode(args[1]) : ""}`);
    await new Promise((r) => setTimeout(r, 20));
    return op === "readFileBuffer" ? new TextEncoder().encode("abc from the page") : undefined;
  };
  const main = dataUrl(`import fs from ${JSON.stringify(fsUrl)};
fs.readFile("a.txt", "utf8", (err, text) => console.log("callback:", text));
console.log("sync:", fs.readFileSync("a.txt", "utf8"));
fs.writeFileSync("out.txt", "written");
const back = await fs.promises.readFile("out.txt", "utf8");
fs.mkdirSync("/home/d/e", { recursive: true });
console.log("exists:", fs.existsSync("/home/d/e"));`);
  const r = await run({ pre: "", main, snap }, 5000, onFs);
  assert.equal(r.stderr, "");
  assert.deepEqual(r.stdout.trim().split("\n").sort(), ["callback: abc from the page", "exists: true", "sync: abc"]);
  assert.deepEqual(calls, ["readFileBuffer /home/a.txt", "writeFile /home/out.txt written", "readFileBuffer /home/out.txt", "mkdir /home/d/e"]);
});

test("a sync change the page can't apply is reported", async () => {
  const fsUrl = dataUrl(fsShim());
  const main = dataUrl(`import fs from ${JSON.stringify(fsUrl)}; fs.writeFileSync("/home/x.txt", "x"); console.log("done");`);
  const r = await run({ pre: "", main, snap }, 5000, async () => {
    throw Object.assign(new Error("EACCES: permission denied, write '/home/x.txt'"), { code: "EACCES" });
  });
  assert.equal(r.stdout, "done\n");
  assert.match(r.stderr, /a sync writeFile didn't reach the shell's files: EACCES/);
});
