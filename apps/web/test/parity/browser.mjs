// The browser half of the parity check: headless Chrome opens test/parity/shell.html on Vite's dev server, each repo
// (a clone at the pinned commit, .git included) is copied onto the page's disk under /repos/<name>, and each case in
// cases.mjs runs through Beep's real bash tool. Writes apps/web/test/results/parity-browser.json.
//   node apps/web/test/parity/browser.mjs [--only beep,tilde] [--case "npm test,tsc -b"] [--cmd "one line" [--ms N]]
// Needs Chrome and network access to esm.sh, jsDelivr and unpkg (through HTTPS_PROXY when set).
import { execSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { FIXTURE, REPOS } from "./cases.mjs";

const here = path.dirname(new URL(import.meta.url).pathname);
const web = path.resolve(here, "../..");
const outFile = path.join(here, "../results/parity-browser.json");
const srcDir = process.env.PARITY_SRC ?? "/tmp/beep-parity/src";
const arg = (k) => {
  const i = process.argv.indexOf(k);
  return i > 0 ? process.argv[i + 1] : undefined;
};
const only = arg("--only")?.split(",");
const onlyCase = arg("--case")?.split(",");
const adhoc = arg("--cmd");
const chrome = process.env.CHROME ?? "google-chrome";
const logFile = path.join(os.tmpdir(), "beep-parity-console.log");
fs.writeFileSync(logFile, "");

function source(r) {
  const dir = path.join(srcDir, r.name);
  if (r.fixture) {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.cpSync(path.join(here, "fixtures", r.name), dir, { recursive: true });
    execSync("git init -q -b main && git add -A && git -c user.name=p -c user.email=p@p commit -qm fixture", { cwd: dir });
  } else if (!fs.existsSync(path.join(dir, ".git")) || execSync("git rev-parse HEAD", { cwd: dir }).toString().trim() !== r.sha) {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
    execSync(`git init -q && git remote add origin https://github.com/${r.repo}.git && git fetch -q --depth 1 origin ${r.sha} && git checkout -q -b main FETCH_HEAD`, { cwd: dir, env: { ...process.env, GIT_LFS_SKIP_SMUDGE: "1" } });
  }
  const files = [];
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.name === "node_modules") continue;
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) files.push({ path: path.relative(dir, p), data: fs.readFileSync(p) });
    }
  };
  walk(dir);
  return files;
}

// ── Vite and Chrome ──
const { createServer } = await import(path.join(web, "../../node_modules/vite/dist/node/index.js"));
const server = await createServer({ root: web, configFile: path.join(web, "vite.config.ts"), server: { port: 0, host: "127.0.0.1" }, logLevel: "warn" });
await server.listen();
const base = `http://127.0.0.1:${server.httpServer.address().port}`;
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "beep-parity-"));
const flags = ["--headless=new", "--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage", "--remote-debugging-port=0", `--user-data-dir=${profile}`];
if (process.env.HTTPS_PROXY) flags.push(`--proxy-server=${process.env.HTTPS_PROXY}`);
const proc = spawn(chrome, [...flags, `${base}/test/parity/shell.html`], { stdio: ["ignore", "ignore", "pipe"] });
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
for (let i = 0; i < 100 && !target; i++) {
  target = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find((t) => t.type === "page" && t.url.startsWith(base));
  if (!target) await new Promise((r) => setTimeout(r, 100));
}
const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((r) => (ws.onopen = r));
let id = 0;
const pending = new Map();
ws.onmessage = (e) => {
  const m = JSON.parse(e.data);
  if (m.id) pending.get(m.id)?.(m);
  else if (m.method === "Runtime.consoleAPICalled") fs.appendFileSync(logFile, `[${m.params.type}] ${m.params.args.map((a) => a.value ?? a.description ?? "").join(" ")}\n`);
  else if (m.method === "Runtime.exceptionThrown") fs.appendFileSync(logFile, `[exception] ${m.params.exceptionDetails?.exception?.description ?? m.params.exceptionDetails?.text}\n`);
};
const send = (method, params) => new Promise((r) => { pending.set(++id, r); ws.send(JSON.stringify({ id, method, params })); });
await send("Runtime.enable", {});
const evaluate = async (expression) => {
  const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
  if (r.result?.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description ?? r.result.exceptionDetails.text);
  return r.result?.result?.value;
};
for (let i = 0; i < 300 && !(await evaluate("Boolean(window.ready)").catch(() => false)); i++) await new Promise((r) => setTimeout(r, 200));

const results = fs.existsSync(outFile) ? JSON.parse(fs.readFileSync(outFile, "utf8")) : { side: "browser", repos: {} };
results.chrome = execSync(`${chrome} --version`).toString().trim();
const targets = [...REPOS, { ...FIXTURE, fixture: true }].filter((r) => !only || only.includes(r.name));
try {
  for (const r of targets) {
    const files = source(r);
    const dir = `/repos/${r.name}`;
    await evaluate(`wipe(${JSON.stringify(dir)})`);
    for (let i = 0; i < files.length; ) {
      const batch = [];
      let bytes = 0;
      while (i < files.length && bytes < 4 << 20) {
        batch.push({ path: `${dir}/${files[i].path}`, b64: files[i].data.toString("base64") });
        bytes += files[i].data.length;
        i++;
      }
      await evaluate(`putFiles(${JSON.stringify(batch)})`);
    }
    console.log(`${r.name}: ${files.length} files on the page's disk`);
    const cases = results.repos[r.name]?.sha === (r.sha ?? "fixture") ? results.repos[r.name].cases : {};
    if (adhoc) {
      const res = await evaluate(`Promise.race([sh(${JSON.stringify(adhoc)}, ${JSON.stringify(dir)}), new Promise((r) => setTimeout(() => r("page gave up after ${Number(arg("--ms") ?? 120000)} ms"), ${Number(arg("--ms") ?? 120000)}))])`);
      console.log(JSON.stringify(res, null, 1));
      continue;
    }
    for (const c of r.cases) {
      if (onlyCase && !onlyCase.includes(c.id)) continue;
      const t0 = Date.now();
      const res = await evaluate(`sh(${JSON.stringify(c.cmd)}, ${JSON.stringify(dir)})`);
      cases[c.id] = { cmd: c.cmd, ...res, ...(c.out ? { files: await evaluate(`listFiles(${JSON.stringify(`${dir}/${c.out}`)})`) } : {}) };
      console.log(`${r.name}: ${c.id} → exit ${res.exit} in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
    }
    results.repos[r.name] = { sha: r.sha ?? "fixture", cases };
    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    fs.writeFileSync(outFile, JSON.stringify(results, null, 1) + "\n");
  }
} finally {
  ws.close();
  const gone = new Promise((r) => proc.once("exit", r));
  proc.kill();
  await Promise.race([gone, new Promise((r) => setTimeout(r, 5000))]);
  await server.close();
  fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
console.log(`wrote ${outFile} (page console: ${logFile})`);
