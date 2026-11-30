import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { Jobs, PROFILES, type Job, type Session } from "@beep/core";
import { clearFiles, FILES_KEY, homeFiles, replaceHome, resetShell, runTool, type ToolContext } from "../src/tools.ts";
import { tempDisk } from "./disk.ts";

function ctx(fetch?: typeof globalThis.fetch, extra: Partial<ToolContext> = {}) {
  const store = new Map<string, string>();
  const disk = tempDisk();
  const history: Session[] = [
    { id: "2026/11/20 (Fri)", date: "2026/11/20 (Fri)", turns: [{ role: "user", content: "My dog Biscuit hates the vacuum." }, { role: "assistant", content: "Poor Biscuit." }] },
  ];
  const c: ToolContext = {
    history, profile: PROFILES.claude, fetch, disk,
    store: { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => void store.set(k, v), removeItem: (k) => void store.delete(k) },
    ...extra,
  };
  return { store, disk, ctx: c, run: async (command: string) => runTool("bash", { command }, c) };
}

test("bash keeps /home on the disk between runs, and /tmp only for the page", async () => {
  resetShell();
  const { disk, run } = ctx();
  await run("mkdir -p notes && echo milk > notes/shop.txt && echo scratch > /tmp/x");
  assert.equal(fs.readFileSync(path.join(disk.root, "home/notes/shop.txt"), "utf8"), "milk\n");
  resetShell(); // a reload: /home comes back from the disk, /tmp doesn't
  const r = await run("cat ~/notes/shop.txt; cat /tmp/x");
  assert.match(r.output, /^milk\n/);
  assert.match(r.output, /exit code 1/);
  assert.equal(r.label, "$ cat ~/notes/shop.txt; cat /tmp/x (exit 1)");
  assert.match((await run("ls /")).output, /home\nrepos\ntmp/);
});

test("files kept in localStorage by older versions move to the disk once, and the old key goes", async () => {
  resetShell();
  const { store, run } = ctx();
  store.set(FILES_KEY, JSON.stringify({ "/home/a.txt": "from before\n", "/etc/x": "not home" }));
  assert.equal((await run("cat a.txt; ls /")).output, "from before\nhome\nrepos\ntmp\n");
  assert.equal(store.has(FILES_KEY), false);
});

test("export, import and Delete everything read and replace what's on the disk", async () => {
  resetShell();
  const { disk, run } = ctx();
  await run("echo one > a.txt && mkdir -p d && echo two > d/b.txt && git init /repos/demo");
  assert.deepEqual(await homeFiles(disk, undefined), { "/home/a.txt": "one\n", "/home/d/b.txt": "two\n" });
  await replaceHome({ "/home/c.txt": "three\n" }, disk);
  assert.equal((await run("ls")).output, "c.txt\n");
  await clearFiles(disk);
  assert.equal((await run("ls /home /repos")).output, "/home:\n\n/repos:\n");
});

test("git on /repos: init, add, commit, log; .git stays out of reach of file commands", async () => {
  resetShell();
  const { run } = ctx();
  const r = await run('git init /repos/demo && cd /repos/demo && echo hi > a.txt && git add . && git commit -m "First" && git log --format=%s && ls -a');
  assert.match(r.output, /Initialized empty Git repository in \/repos\/demo\/\.git\//);
  assert.match(r.output, /\[main \(root-commit\) [0-9a-f]{7}\] First/);
  assert.match(r.output, /\nFirst\n\.\n\.\.\na\.txt\n$/);
  for (const line of ["cat /repos/demo/.git/HEAD", "echo x > /repos/demo/.git/config", "ls /repos/demo/.git"]) {
    const out = (await run(line)).output;
    assert.match(out, /exit code [12]/, line);
    assert.doesNotMatch(out, /ref: refs|\[core\]|objects/, line);
  }
  assert.match((await run("cd /repos/demo && echo more >> a.txt && git status -s")).output, /^ M a\.txt\n/);
});

test("git push: never forced; a branch that isn't agent/ asks first, and a no (or no one to ask) stops it", async () => {
  resetShell();
  const asked: string[] = [];
  const { run, disk } = ctx(undefined, { approve: async (a) => (asked.push(`${a.label} [${a.grant}]`), false) });
  await run("git init /repos/demo && cd /repos/demo && echo a > a && git add a && git commit -m one");
  await disk.git.addRemote({ fs: disk.fs, dir: "/repos/demo", remote: "origin", url: "https://github.com/k/demo.git" });
  const no = await run("cd /repos/demo && git push");
  assert.match(no.output, /didn't allow pushing to main in k\/demo/);
  assert.deepEqual(asked, ["Push 1 commit to main in k/demo? [push k/demo main]"]);
  assert.match((await run("cd /repos/demo && git push --force")).output, /Beep never force-pushes/);
  resetShell();
  const alone = ctx();
  await alone.run('git init /repos/demo && cd /repos/demo && echo a > a && git add a && git commit -m one');
  assert.match((await alone.run("cd /repos/demo && git push")).output, /no GitHub origin/);
});

test("git and gh never reach the chats repo; gh signed out says to sign in", async () => {
  resetShell();
  const { store, run } = ctx();
  store.set("beep:github-repo", JSON.stringify({ owner: "k", name: "beep-chats", branch: "main" }));
  assert.match((await run("git clone k/beep-chats")).output, /Beep chats repo/);
  assert.match((await run("gh pr list -R k/demo")).output, /sign in to GitHub in Settings/);
  store.set("beep:github", JSON.stringify({ access_token: "t" }));
  assert.match((await run("gh api repos/k/beep-chats/contents")).output, /Beep chats repo/);
  assert.match((await run("gh pr list -R K/Beep-Chats")).output, /Beep chats repo/);
});

test("custom commands: bc, man, --help, curl and wiki", async () => {
  resetShell();
  const fetch = (async (url: string) =>
    url.includes("wikipedia")
      ? new Response(JSON.stringify({ query: { pages: [{ title: "Emma Stone", extract: "American actress.", fullurl: "https://en.wikipedia.org/wiki/Emma_Stone", index: 1 }] } }))
      : new Response("plain text page\nline two\n", { headers: { "content-type": "text/plain" } })) as unknown as typeof globalThis.fetch;
  const { run: exec } = ctx(fetch);
  const run = async (command: string) => (await exec(command)).output;
  assert.equal(await run('echo "15% of 240" | bc -l'), "36\n");
  assert.match(await run("man"), /curl +curl URL/);
  assert.match(await run("man"), /git +real git/);
  assert.match(await run("git --help"), /git clone owner\/name/);
  assert.match(await run("curl --help"), /GET only/);
  assert.equal(await run("curl example.com | grep two"), "line two\n");
  assert.match(await run("curl -X POST https://example.com"), /only reads pages/);
  assert.match(await run("wiki emma stone"), /^Emma Stone \(https:\/\/en\.wikipedia\.org\/wiki\/Emma_Stone\)\nAmerican actress\./);
});

test("search_history uses core's search", async () => {
  const { ctx: c } = ctx();
  const r = await runTool("search_history", { query: "Biscuit vacuum" }, c);
  assert.match(r.output, /Biscuit hates the vacuum/);
  assert.equal(r.label, "searched past chats for “Biscuit vacuum”");
});

test("bash with background starts a job and returns at once; the job's record has the output and exit code", async () => {
  resetShell();
  const ended: Job[] = [];
  const jobs = new Jobs([], (j) => j.status !== "running" && ended.push(j));
  const { ctx: c } = ctx(undefined, { jobs: jobs.at() });
  const r = await runTool("bash", { command: "sleep 0.2; echo built > /home/out.txt; cat /home/out.txt; ls /nope", background: true }, c);
  assert.equal(r.isError, false);
  assert.equal(r.label, "$ sleep 0.2; echo built > /home/out.txt; cat /home/out.txt; ls /nope (background job 1)");
  assert.match(r.output, /^Started background job 1: sleep 0\.2;/);
  assert.equal(jobs.running().length, 1);
  assert.match((await runTool("job_status", {}, c)).output, /job 1 is running/);
  while (!ended.length) await new Promise((done) => setTimeout(done, 20));
  const job = ended[0]!;
  assert.equal(job.status, "failed");
  assert.equal(job.exitCode, 2);
  assert.equal(job.output, "built\n\nstderr:\nls: /nope: No such file or directory\n");
  assert.match((await runTool("job_status", { id: "1" }, c)).output, /^Background job 1 failed \(exit 2\)/);
  // A command in the turn still sees what the job wrote.
  assert.equal((await runTool("bash", { command: "cat /home/out.txt" }, c)).output, "built\n");
});

test("Stop halts the job's shell: what came after never runs", async () => {
  resetShell();
  const jobs = new Jobs([]);
  const { ctx: c, disk } = ctx(undefined, { jobs: jobs.at() });
  await runTool("bash", { command: "sleep 1; echo late > /home/after.txt", background: true }, c);
  await new Promise((done) => setTimeout(done, 100));
  assert.equal(jobs.stop("1"), true);
  assert.equal(jobs.list[0]!.status, "stopped");
  await new Promise((done) => setTimeout(done, 1500));
  assert.equal(fs.existsSync(path.join(disk.root, "home/after.txt")), false);
  const { ctx: bare } = ctx();
  const r = await runTool("bash", { command: "sleep 1", background: true }, bare);
  assert.equal(r.isError, true);
  assert.match(r.output, /Background jobs aren't available here/);
});

test("a job's ask waits on approveJob, and Stop answers it no instead of leaving the job waiting", async () => {
  resetShell();
  const jobs = new Jobs([]);
  let asked: { id: string; label: string; signal: AbortSignal } | undefined;
  const turnAsks: string[] = [];
  const { ctx: c, disk } = ctx(undefined, {
    jobs: jobs.at(),
    approve: async (a) => (turnAsks.push(a.label), true),
    // Never answered by the user: only the job's signal can end it.
    approveJob: (id, a, signal) => new Promise((resolve) => ((asked = { id, label: a.label, signal }), signal.addEventListener("abort", () => resolve(false)))),
  });
  await runTool("bash", { command: "git init /repos/demo && cd /repos/demo && echo a > a && git add a && git commit -m one" }, c);
  await disk.git.addRemote({ fs: disk.fs, dir: "/repos/demo", remote: "origin", url: "https://github.com/k/demo.git" });
  await runTool("bash", { command: "cd /repos/demo && git push; echo after > /home/pushed.txt", background: true }, c);
  while (!asked) await new Promise((done) => setTimeout(done, 20));
  assert.equal(asked.id, "1");
  assert.match(asked.label, /Push 1 commit to main in k\/demo/);
  assert.deepEqual(turnAsks, [], "never the turn's approve");
  jobs.stop("1");
  assert.equal(asked.signal.aborted, true);
  await new Promise((done) => setTimeout(done, 300));
  assert.equal(jobs.list[0]!.status, "stopped");
  assert.equal(fs.existsSync(path.join(disk.root, "home/pushed.txt")), false);
});
