import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { PROFILES } from "@beep/core";
import { HELP, REAL_NODE_NOTE, resetShell, runTool, toolDefs, type ToolContext } from "../src/tools.ts";
import { capOutput, copyBack, hashOf, plainText, projectRoot, resetRealNode, runInBox, syncIn, type ShellFs } from "../src/realnode.ts";
import { REAL_NODE_KEY } from "../src/isolation.ts";
import { FakeBox, type Program } from "./fakebox.ts";
import { tempDisk } from "./disk.ts";

function setup(programs: Record<string, Program> = {}, extra: Partial<ToolContext> = {}) {
  resetShell();
  const store = new Map<string, string>();
  const disk = tempDisk();
  const box = new FakeBox(programs);
  const c: ToolContext = {
    history: [], profile: PROFILES.claude, disk,
    store: { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => void store.set(k, v), removeItem: (k) => void store.delete(k) },
    realNode: { box: async () => box },
    ...extra,
  };
  const write = (p: string, text: string) => {
    fs.mkdirSync(path.join(disk.root, path.dirname(p)), { recursive: true });
    fs.writeFileSync(path.join(disk.root, p), text);
  };
  const read = (p: string) => (fs.existsSync(path.join(disk.root, p)) ? fs.readFileSync(path.join(disk.root, p), "utf8") : undefined);
  return { box, disk, store, ctx: c, write, read, run: (command: string) => runTool("bash", { command }, c) };
}

/** The command's stdout, without the shell's "stderr:" and "exit code" parts. */
const stdoutOf = (r: { output: string }) => r.output.replace(/\nexit code \d+$/, "").replace(/\nstderr:\n[\s\S]*$/, "");

const npmTest: Program = async (run, box, out) => {
  out(`\x1b[1m> app@1.0.0 test\x1b[0m\r\n> node --test\r\n`);
  out(`ok 1 - adds\r\n`);
  return box.text(`${run.cwd}/fail`) ? 1 : 0;
};

test("off: the shell's own node is untouched; programs it has no command for say how to get real Node, with CI as the fallback", async () => {
  const { run, box } = setup({}, { realNode: undefined });
  // pnpm: #39 gives the shell its own node, npm, npx and tsc (from the CDN), which stay as they are when it's off.
  const r = await run("cd /home && pnpm install");
  assert.match(r.output, /pnpm: real Node is off\. Ask the user to turn on Settings → Real Node \(WebContainer\) and reload the page\./);
  assert.match(r.output, /gh run list --branch <branch> and gh run view <id>/);
  assert.match(r.output, /exit code 127/);
  for (const p of ["pnpm install", "yarn test", "vitest run"]) assert.match((await run(p)).output, /real Node is off/, p);
  for (const p of ["npx --help", "tsc --help"]) assert.doesNotMatch((await run(p)).output, /real Node is off/, p);
  // node is the shell's own: its sandbox Worker (none in Node, so it says that), and its own help.
  assert.match((await run('node -e "1+1"')).output, /node: no JavaScript (sandbox|Worker) here/);
  assert.equal((await run("node --help")).output, HELP.node!.trim() + "\n");
  assert.equal((await run("pnpm --help")).output, HELP["real-node"]!.trim() + "\n");
  assert.equal((await run("man real-node")).output, HELP["real-node"]!.trim() + "\n");
  assert.equal(box.runs.length, 0);
});

test("on in Settings but the page isn't isolated: it says to reload", async () => {
  const { run, store } = setup({}, { realNode: undefined });
  store.set(REAL_NODE_KEY, "on");
  assert.match((await run("pnpm install")).output, /real Node is on in Settings, but this page isn't cross-origin isolated, so it can't start\. Ask the user to reload the page\./);
});

test("routing: the program runs in the container, in the folder you're in; cd, pipes and && stay in the shell", async () => {
  const { run, write, box } = setup({ npm: npmTest, node: async (r, _b, out) => (out(r.args[0] === "-v" ? "v22.12.0\r\n" : "?\r\n"), 0) });
  write("/repos/app/package.json", '{"name":"app"}');
  write("/repos/app/src/a.js", "export const a = 1;");
  const r = await run("cd /repos/app/src && npm test | tail -1 && echo done");
  assert.equal(stdoutOf(r), "ok 1 - adds\ndone\n");
  assert.deepEqual(box.runs[0]!.program, "npm");
  assert.deepEqual(box.runs[0]!.args, ["test"]);
  assert.equal(box.runs[0]!.cwd, "repos/app/src");
  // The project's bins come first on PATH, nearest first; CI keeps test runners out of watch mode.
  assert.equal(box.runs[0]!.env.PATH, "/home/beep/repos/app/src/node_modules/.bin:/home/beep/repos/app/node_modules/.bin:/usr/local/bin:/bin");
  assert.equal(box.runs[0]!.env.CI, "true");
  assert.equal(box.runs[0]!.env.npm_config_yes, "false");
  assert.equal(box.runs[0]!.env.HOME, undefined, "the shell's own variables stay behind");
  assert.match(r.output, /stderr:\nreal Node: copied 2 of 2 files from \/repos\/app into the container\.\n/);
  assert.equal((await run("cd /repos/app && node -v")).output, "v22.12.0\n");
  assert.equal(box.runs.length, 2);
});

test("exit codes and terminal output: colors and \\r redraws go, \\r\\n becomes \\n, workdir paths read as the shell's", async () => {
  const { run, write, box } = setup({
    npm: async (r, b, out) => {
      out("\x1b[2K\x1b[1G⠙ idealTree\r⠹ reify\radded 3 packages\r\n");
      out(`Error: ${b.workdir}/repos/app/x.js failed\r\n`);
      return 2;
    },
  });
  write("/repos/app/package.json", "{}");
  const r = await run("cd /repos/app && npm install");
  assert.equal(stdoutOf(r), "added 3 packages\nError: /repos/app/x.js failed\n");
  assert.match(r.output, /exit code 2$/);
  assert.match(r.label, /\(exit 2\)$/);
  assert.equal(box.runs.length, 1);
});

test("absolute shell paths in arguments mean the same files in the container", async () => {
  const { run, write, box } = setup({ node: async () => 0 });
  write("/home/proj/package.json", "{}");
  write("/home/proj/x.js", "1");
  await run("cd /home/proj && node /home/proj/x.js --out=/tmp/y rel.js");
  assert.deepEqual(box.runs[0]!.args, ["/home/beep/home/proj/x.js", "--out=/home/beep/tmp/y", "rel.js"]);
});

test("sync in: skips node_modules and .git, sends only changed files after the first time, removes deleted ones", async () => {
  const { run, write, box, disk } = setup({ npm: npmTest });
  await run("git init /repos/app");
  write("/repos/app/package.json", "{}");
  write("/repos/app/a.js", "1");
  write("/repos/app/node_modules/left/index.js", "x");
  write("/repos/app/lib/b.js", "2");
  await run("cd /repos/app && npm test");
  assert.deepEqual([...box.writes].sort(), ["repos/app/a.js", "repos/app/lib/b.js", "repos/app/package.json"]);
  assert.ok(![...box.files.keys()].some((k) => k.includes(".git/") || k.includes("node_modules")));
  box.writes.length = 0;
  await new Promise((r) => setTimeout(r, 5)); // a later mtime
  write("/repos/app/a.js", "11");
  fs.rmSync(path.join(disk.root, "repos/app/lib/b.js"));
  const r = await run("cd /repos/app && npm test");
  assert.deepEqual(box.writes, ["repos/app/a.js"]);
  assert.equal(box.text("repos/app/a.js"), "11");
  assert.equal(box.files.has("repos/app/lib/b.js"), false);
  assert.match(r.output, /copied 1 of 2 files from \/repos\/app into the container, removed 1/);
  box.writes.length = 0;
  const quiet = await run("cd /repos/app && npm test");
  assert.deepEqual(box.writes, []);
  assert.doesNotMatch(quiet.output, /stderr/, "nothing to say when nothing moved");
});

test("copy back: changed and new files come back, never node_modules; .gitignore'd output stays unless COPY_BACK=all", async () => {
  const install: Program = async (r, b) => {
    b.put(`${r.cwd}/package-lock.json`, '{"lockfileVersion":3}');
    b.put(`${r.cwd}/node_modules/dep/index.js`, "module.exports = 1");
    b.put(`${r.cwd}/src/a.js`, "formatted");
    b.put(`${r.cwd}/dist/a.js`, "built");
    b.put(`${r.cwd}/app.tsbuildinfo`, "{}");
    return 0;
  };
  const { run, write, read } = setup({ npm: install, npx: install });
  await run("git init /repos/app");
  write("/repos/app/.gitignore", "node_modules/\ndist/\n*.tsbuildinfo\n");
  write("/repos/app/package.json", "{}");
  write("/repos/app/src/a.js", "messy");
  const r = await run("cd /repos/app && npm install");
  assert.equal(read("/repos/app/package-lock.json"), '{"lockfileVersion":3}');
  assert.equal(read("/repos/app/src/a.js"), "formatted");
  assert.equal(read("/repos/app/node_modules/dep/index.js"), undefined);
  assert.equal(read("/repos/app/dist/a.js"), undefined);
  assert.equal(read("/repos/app/app.tsbuildinfo"), undefined);
  assert.match(r.output, /copied back package-lock\.json, src\/a\.js/);
  assert.match(r.output, /left app\.tsbuildinfo, dist\/ in the container, since \.gitignore ignores them/);
  // Said once: the next run doesn't repeat it.
  assert.doesNotMatch((await run("cd /repos/app && npm install")).output, /\.gitignore/);
  // git sees the copied-back files.
  assert.match((await run("cd /repos/app && git status -s")).output, /\?\? package-lock\.json/);
  await run("cd /repos/app && COPY_BACK=all npx tsc");
  assert.equal(read("/repos/app/dist/a.js"), "built");
  assert.equal(read("/repos/app/app.tsbuildinfo"), "{}");
  assert.equal(read("/repos/app/node_modules/dep/index.js"), undefined);
});

test("copy back: a file the command deletes is deleted in the shell too, and not sent back in next time", async () => {
  const { run, write, read, box } = setup({ npm: async (r, b) => (await b.fs.rm(`${r.cwd}/old.txt`), 0) });
  write("/home/p/package.json", "{}");
  write("/home/p/old.txt", "bye");
  const r = await run("cd /home/p && npm run clean");
  assert.equal(read("/home/p/old.txt"), undefined);
  assert.match(r.output, /deleted old\.txt, as the command did/);
  box.writes.length = 0;
  await run("cd /home/p && npm run clean");
  assert.deepEqual(box.writes, []);
});

test("a copied-back file isn't sent into the container again", async () => {
  const { run, write, box } = setup({ npm: async (r, b) => (b.put(`${r.cwd}/package-lock.json`, "{}"), 0) });
  write("/home/p/package.json", "{}");
  await run("cd /home/p && npm install");
  box.writes.length = 0;
  await run("cd /home/p && npm test");
  assert.deepEqual(box.writes, []);
});

test("project root: the clone's root in /repos, else the outermost package.json under /home or /tmp, else cwd", async () => {
  const have = new Set(["/home/mono/package.json", "/home/mono/packages/a/package.json", "/tmp/t/package.json"]);
  const f = { exists: async (p: string) => have.has(p) };
  assert.equal(await projectRoot(f, "/repos/beep/apps/web/src"), "/repos/beep");
  assert.equal(await projectRoot(f, "/home/mono/packages/a/src"), "/home/mono");
  assert.equal(await projectRoot(f, "/home/notes"), "/home/notes");
  assert.equal(await projectRoot(f, "/tmp/t/x"), "/tmp/t");
  assert.equal(await projectRoot(f, "/"), null);
  assert.equal(await projectRoot(f, "/repos"), null);
  const { run } = setup({ npm: npmTest });
  assert.match((await run("cd / && npm test")).output, /npm: cd into a project folder first/);
});

test("output keeps its start and end within the cap", () => {
  const long = "a".repeat(10_000) + "b".repeat(30_000);
  const out = capOutput(long);
  assert.ok(out.length < 20_100);
  assert.match(out, /^a{4000}\n… 20000 characters cut …\nb+$/);
  assert.equal(capOutput("short"), "short");
  assert.equal(plainText("50%\r100%\r\ndone\x1b[0m\r\n"), "100%\ndone\n");
  assert.notEqual(hashOf(new Uint8Array([1, 2])), hashOf(new Uint8Array([2, 1])));
});

test("huge output streams through without keeping it all, and still ends with the end", async () => {
  const { run, write } = setup({
    npm: async (_r, _b, out) => {
      for (let i = 0; i < 2000; i++) out(`line ${i} ${"x".repeat(200)}\r\n`);
      out("LAST\r\n");
      return 0;
    },
  });
  write("/home/p/package.json", "{}");
  const r = await run("cd /home/p && npm test");
  const stdout = stdoutOf(r);
  assert.ok(stdout.length < 20_200, String(stdout.length));
  assert.match(stdout, /^line 0 /);
  assert.match(stdout, /characters cut/);
  assert.match(stdout, /LAST\n$/);
});

test("stop kills the process (exit 130), and a run past its time limit is killed (exit 124)", async () => {
  const shellFs = memFs({ "/home/p/package.json": "{}" });
  resetRealNode();
  const box = new FakeBox({ npm: () => "hang" });
  const stop = new AbortController();
  setTimeout(() => stop.abort(), 30);
  const a = await runInBox(box, shellFs, "npm", ["test"], { cwd: "/home/p", signal: stop.signal });
  assert.equal(a.exitCode, 130);
  assert.match(a.stderr, /stopped/);
  assert.equal(box.killed, 1);
  const b = await runInBox(box, shellFs, "npm", ["install"], { cwd: "/home/p", timeoutMs: 40 });
  assert.equal(b.exitCode, 124);
  assert.match(b.stderr, /stopped after 0\.04 seconds/);
  assert.equal(box.killed, 2);
});

test("the stop button reaches a real Node run through the bash tool", async () => {
  const stop = new AbortController();
  const { run, write, box } = setup({ npm: () => "hang" }, { signal: stop.signal });
  write("/home/p/package.json", "{}");
  setTimeout(() => stop.abort(), 50);
  const r = await run("cd /home/p && npm test");
  assert.equal(box.killed, 1);
  assert.match(r.output, /execution aborted/);
});

test("stdin goes to the program through the terminal, then Ctrl-D", async () => {
  const { run, write, box } = setup({ node: async () => 0 });
  write("/home/p/package.json", "{}");
  await run("cd /home/p && echo 'console.log(1)' | node");
  assert.equal(box.runs[0]!.stdin, "console.log(1)\n\x04");
});

test("a container that can't start says so, with the fallback; node runs on the shell's own node instead", async () => {
  const { run } = setup({}, { realNode: { box: async () => { throw new Error("blocked by the browser"); } } });
  const r = await run("cd /home && npm test");
  assert.match(r.output, /npm: real Node couldn't start \(blocked by the browser\)\. Ask the user to reload the page\. Without it, push a branch/);
  const n = (await run('node -e "1"')).output;
  assert.match(n, /node: no JavaScript (sandbox|Worker) here/);
  assert.match(n, /node: real Node couldn't start .* This ran on the shell's own node instead\./s);
});

test("the bash tool tells the model about real Node, and the shell's help covers on and off", () => {
  const bash = toolDefs("claude-sonnet-5-5").find((t) => t.name === "bash") as { description: string };
  assert.ok(bash.description.endsWith(REAL_NODE_NOTE));
  assert.match(REAL_NODE_NOTE, /When the user has Real Node on in Settings, node, npm, npx, pnpm, yarn, tsc and vitest are real Node\.js/);
  assert.match(HELP.all!, /Real Node: with Settings → Real Node on/);
  assert.match(HELP["real-node"]!, /gh run list --branch <branch> and gh run view <id>/);
  assert.match(HELP["real-node"]!, /node_modules lives only in the container/);
});

test("syncIn and copyBack on their own: a fresh container gets everything again after a reset", async () => {
  const shellFs = memFs({ "/home/p/package.json": "{}", "/home/p/a.txt": "a" });
  resetRealNode();
  const box = new FakeBox();
  assert.deepEqual(await syncIn(shellFs, box, "/home/p"), { files: 2, sent: 2, removed: 0 });
  assert.deepEqual(await syncIn(shellFs, box, "/home/p"), { files: 2, sent: 0, removed: 0 });
  assert.deepEqual(await copyBack(shellFs, box, "/home/p"), { changed: [], deleted: [], ignored: [] });
  resetRealNode();
  assert.deepEqual(await syncIn(shellFs, new FakeBox(), "/home/p"), { files: 2, sent: 2, removed: 0 });
});

/** A small in-memory ShellFs. */
function memFs(init: Record<string, string>): ShellFs {
  const files = new Map<string, { data: Uint8Array; mtime: Date }>(Object.entries(init).map(([k, v]) => [k, { data: new TextEncoder().encode(v), mtime: new Date(1000) }]));
  const isDir = (p: string) => [...files.keys()].some((f) => f.startsWith(p + "/"));
  return {
    readdir: async (p) => [...new Set([...files.keys()].filter((f) => f.startsWith(p + "/")).map((f) => f.slice(p.length + 1).split("/")[0]!))],
    stat: async (p) => {
      const f = files.get(p);
      if (f) return { isFile: true, isDirectory: false, size: f.data.length, mtime: f.mtime };
      if (isDir(p)) return { isFile: false, isDirectory: true, size: 0, mtime: new Date(0) };
      throw new Error("ENOENT");
    },
    readFileBuffer: async (p) => files.get(p)!.data,
    writeFile: async (p, data) => void files.set(p, { data, mtime: new Date() }),
    mkdir: async () => {},
    rm: async (p) => void files.delete(p),
    exists: async (p) => files.has(p) || isDir(p),
  };
}

test("a container that stops answering can't hold the copy queue: the run says so and the next one goes ahead", async () => {
  const shellFs = memFs({ "/home/p/package.json": "{}" });
  resetRealNode();
  const stuck = new FakeBox({ npm: async () => 0 });
  stuck.fs.writeFile = () => new Promise(() => {});
  const a = await runInBox(stuck, shellFs, "npm", ["test"], { cwd: "/home/p", copyTimeoutMs: 30 });
  assert.equal(a.exitCode, 1);
  assert.match(a.stderr, /the container didn't answer for 0\.03 seconds/);
  resetRealNode();
  const fine = new FakeBox({ npm: async () => 0 });
  const b = await runInBox(fine, shellFs, "npm", ["test"], { cwd: "/home/p", copyTimeoutMs: 1000 });
  assert.equal(b.exitCode, 0);
  assert.equal(fine.runs.length, 1);
});

test("a page the program opens ($BROWSER, like Vitest's browser mode) loads in this tab at the port's address, until the run ends", async () => {
  const shellFs = memFs({ "/home/p/package.json": "{}" });
  resetRealNode();
  const opened: string[] = [];
  const closed: string[] = [];
  const openPage = (url: string) => (opened.push(url), () => void closed.push(url));
  // Checked after the run: an assert failing inside a fake program would leave it hanging.
  const seen: Record<string, unknown> = {};
  const box = new FakeBox({
    npx: async (run, b, out) => {
      Object.assign(seen, { browser: run.env.BROWSER, opener: b.text("beep-open.js") });
      // The ask can come before the port's event: it waits for it.
      out("[beep] open http://localhost:63315/__vitest_test__/?sessionId=1\r\n");
      out("[beep] open https://example.com/\r\n");
      await new Promise((r) => setTimeout(r, 5));
      seen.beforePort = [...opened];
      b.port(63315, "open");
      Object.assign(seen, { afterPort: [...opened], closedWhileRunning: [...closed] });
      out("Test Files  1 passed (1)\r\n");
      return 0;
    },
  });
  const r = await runInBox(box, shellFs, "npx", ["vitest", "run"], { cwd: "/home/p", openPage });
  assert.equal(r.exitCode, 0, r.stderr);
  assert.match(r.stdout, /1 passed/);
  assert.equal(seen.browser, `${box.workdir}/beep-open.js`);
  assert.match(String(seen.opener), /\[beep\] open/);
  assert.deepEqual(seen.beforePort, []);
  assert.deepEqual(seen.afterPort, ["https://box--63315.example/__vitest_test__/?sessionId=1"]);
  assert.deepEqual(seen.closedWhileRunning, []);
  assert.deepEqual(closed, opened);
  assert.match(r.stderr, /opened the page it asked for \(port 63315\)/);
  assert.match(r.stderr, /didn't open https:\/\/example\.com\//);
  // Without openPage (no page to open it in), nothing changes: no opener, no $BROWSER.
  const plain = new FakeBox({ npx: async (run) => (run.env.BROWSER ? 1 : 0) });
  assert.equal((await runInBox(plain, shellFs, "npx", ["vitest", "run"], { cwd: "/home/p" })).exitCode, 0);
  assert.equal(plain.text("beep-open.js"), undefined);
});
