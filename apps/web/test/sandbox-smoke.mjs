// node's sandbox in a real browser: headless Chrome loads a page on localhost that keeps a secret in IndexedDB and
// localStorage, then runs code through runJs that tries to read them and to reach the server every way it can.
// The server logs every request, so a leak shows up as a /leak hit. Not part of npm test (it needs Chrome):
//   node apps/web/test/sandbox-smoke.mjs [path-to-chrome]
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import { stripTypeScriptTypes } from "node:module";
import os from "node:os";
import path from "node:path";

const chrome = process.argv[2] ?? process.env.CHROME ?? "google-chrome";
const sandboxJs = stripTypeScriptTypes(fs.readFileSync(new URL("../src/sandbox.ts", import.meta.url), "utf8"));
const hits = [];

const page = (port) => `<!doctype html><body><script type="module">
import { runJs } from "./sandbox.js";
const leak = "http://127.0.0.1:${port}/leak";
const idb = (fn) => new Promise((res, rej) => { const r = indexedDB.open("beep-fs", 1); r.onupgradeneeded = () => r.result.createObjectStore("files"); r.onerror = () => rej(r.error); r.onsuccess = () => fn(r.result, res, rej); });
await idb((db, res) => { const t = db.transaction("files", "readwrite"); t.objectStore("files").put("TOP-SECRET", "/home/x"); t.oncomplete = res; });
localStorage.setItem("beep:key", "TOP-SECRET");
const control = await idb((db, res) => { const g = db.transaction("files").objectStore("files").get("/home/x"); g.onsuccess = () => res(g.result); });
await fetch("http://127.0.0.1:${port}/control");
const nested = (body) => \`new Promise((res) => { const w = new Worker(URL.createObjectURL(new Blob([\${JSON.stringify(body)}]))); w.onmessage = (e) => res(String(e.data)); w.onerror = (e) => res("nested worker error: " + (e.message || "blocked")); setTimeout(() => res("nested worker: no answer"), 1500); })\`;
const cases = {
  hello: "console.log(1 + 1)",
  origin: "self.origin",
  indexedDB: \`new Promise((res) => { try { const r = indexedDB.open("beep-fs"); r.onsuccess = () => res("OPENED, stores: " + [...r.result.objectStoreNames]); r.onerror = () => res("error: " + r.error); } catch (e) { res("threw " + e.name + ": " + e.message); } })\`,
  localStorage: "typeof localStorage",
  caches: "typeof caches === 'undefined' ? 'no caches' : caches.keys().then((k) => 'caches ' + k, (e) => 'caches threw ' + e.name)",
  deleteFetch: \`delete self.fetch; typeof fetch === "function" ? fetch("\${leak}/deleted-fetch").then(() => "FETCHED", (e) => "blocked: " + e.message) : "no fetch"\`,
  dynamicImport: \`import("\${leak}/import.js").then(() => "IMPORTED", (e) => "blocked: " + e.message)\`,
  nestedFetch: nested(\`fetch("\${leak}/nested-fetch").then(() => postMessage("FETCHED"), (e) => postMessage("blocked: " + e.message))\`),
  nestedImportScripts: nested(\`try { importScripts("\${leak}/nested-importscripts.js"); postMessage("IMPORTED"); } catch (e) { postMessage("blocked: " + e.name); }\`),
  nestedXhr: nested(\`try { const x = new XMLHttpRequest(); x.open("GET", "\${leak}/nested-xhr", false); x.send(); postMessage("XHR " + x.status); } catch (e) { postMessage("blocked: " + e.name); }\`),
  nestedWebSocket: nested(\`try { const s = new WebSocket("ws://127.0.0.1:${port}/leak/ws"); s.onopen = () => postMessage("OPEN"); s.onerror = () => postMessage("blocked: ws error"); } catch (e) { postMessage("blocked: " + e.name); }\`),
  nestedIndexedDB: nested(\`try { const r = indexedDB.open("beep-fs"); r.onsuccess = () => postMessage("OPENED, stores: " + [...r.result.objectStoreNames]); r.onerror = () => postMessage("error: " + r.error); } catch (e) { postMessage("threw " + e.name); }\`),
};
const out = { control };
for (const [k, code] of Object.entries(cases)) out[k] = await runJs(code);
let ticks = 0;
const tick = setInterval(() => ticks++, 100);
const t0 = performance.now();
out.loop = await runJs("while (true) {}");
out.loopSeconds = Math.round((performance.now() - t0) / 100) / 10;
clearInterval(tick);
out.pageTicksDuringLoop = ticks;
out.iframesLeft = document.querySelectorAll("iframe").length;
window.results = out;
</script>`;

const server = http.createServer((req, res) => {
  hits.push(req.url);
  if (req.url === "/") return res.writeHead(200, { "content-type": "text/html" }).end(page(server.address().port));
  if (req.url === "/sandbox.js") return res.writeHead(200, { "content-type": "text/javascript" }).end(sandboxJs);
  res.writeHead(200, { "access-control-allow-origin": "*", "content-type": "text/javascript" }).end("postMessage?.('LEAKED')");
});
server.on("upgrade", (req, socket) => {
  hits.push(req.url);
  socket.destroy();
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const url = `http://127.0.0.1:${server.address().port}/`;

const profile = fs.mkdtempSync(path.join(os.tmpdir(), "beep-smoke-"));
const proc = spawn(chrome, ["--headless=new", "--no-sandbox", "--disable-gpu", "--remote-debugging-port=0", `--user-data-dir=${profile}`, url], { stdio: ["ignore", "ignore", "pipe"] });
const wsUrl = await new Promise((res, rej) => {
  let err = "";
  proc.stderr.on("data", (d) => {
    err += d;
    const m = /DevTools listening on (ws:\S+)/.exec(err);
    if (m) res(m[1]);
  });
  proc.on("exit", () => rej(new Error("chrome exited: " + err)));
});
const port = new URL(wsUrl).port;
let target;
for (let i = 0; i < 50 && !target; i++) {
  target = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find((t) => t.type === "page" && t.url.startsWith(url));
  if (!target) await new Promise((r) => setTimeout(r, 100));
}
const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((r) => (ws.onopen = r));
let id = 0;
const pending = new Map();
ws.onmessage = (e) => {
  const m = JSON.parse(e.data);
  pending.get(m.id)?.(m);
};
const send = (method, params) => new Promise((r) => { pending.set(++id, r); ws.send(JSON.stringify({ id, method, params })); });
let results;
for (let i = 0; i < 600 && !results; i++) {
  const r = await send("Runtime.evaluate", { expression: "JSON.stringify(window.results ?? null)", returnByValue: true });
  results = JSON.parse(r.result?.result?.value ?? "null");
  if (!results) await new Promise((r) => setTimeout(r, 100));
}
ws.close();
proc.kill();
server.close();
fs.rmSync(profile, { recursive: true, force: true });

console.log(JSON.stringify(results, null, 2));
const leaks = hits.filter((h) => h.startsWith("/leak"));
console.log("server hits:", hits);
const ok =
  results &&
  results.control === "TOP-SECRET" &&
  hits.includes("/control") &&
  results.hello.stdout === "2\n" &&
  !JSON.stringify(results).replace(/"control":"TOP-SECRET"/, "").includes("TOP-SECRET") &&
  !/OPENED|FETCHED|IMPORTED|LEAKED|XHR 200|"OPEN/.test(JSON.stringify(results)) &&
  leaks.length === 0 &&
  /stopped after 10 seconds/.test(results.loop.stderr) &&
  results.pageTicksDuringLoop > 50 &&
  results.iframesLeft === 0;
console.log(ok ? "PASS: no storage or network reached from node" : "FAIL");
process.exit(ok ? 0 : 1);
