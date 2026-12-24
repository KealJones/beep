import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { Jobs, PROFILES, type Hook, type Job, type Session } from "@beep/core";
import * as ops from "../src/gitops.ts";
import { clearFiles, FILES_KEY, homeFiles, replaceHome, resetShell, runTool, seedRepo, type ToolContext } from "../src/tools.ts";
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

test("npm install pins the exact version esm.sh serves; uninstall and ls edit and read package.json", async () => {
  resetShell();
  const asked: string[] = [];
  const fetch = (async (url: string) => {
    asked.push(url);
    if (url.includes("no-such-pkg")) return new Response("not found", { status: 404 });
    const v = url.includes("lodash@^3") ? "3.10.1" : url.includes("lodash") ? "4.17.21" : "2.30.0";
    return new Response(`/* esm.sh - ${url.split("/").pop()!.split("@")[0]}@${v} */\nexport * from "/x.mjs";`);
  }) as unknown as typeof globalThis.fetch;
  const { disk, run } = ctx(fetch);
  await run("mkdir -p app");
  assert.match((await run("cd app && npm install lodash")).output, /added lodash@4\.17\.21\n/);
  assert.match((await run("cd app && npm i lodash@^3 -D")).output, /added lodash@3\.10\.1 \(what \^3 gives today\)/);
  assert.match((await run("cd app && npm i moment")).output, /added moment@2\.30\.0/);
  const pkg = JSON.parse(fs.readFileSync(path.join(disk.root, "home/app/package.json"), "utf8"));
  assert.deepEqual([pkg.dependencies, pkg.devDependencies], [{ moment: "2.30.0" }, { lodash: "3.10.1" }]);
  assert.deepEqual(asked, ["https://esm.sh/lodash", "https://esm.sh/lodash@^3", "https://esm.sh/moment"]);
  assert.match((await run("cd app && npm i no-such-pkg")).output, /isn't on npm \(esm\.sh said HTTP 404\)/);
  assert.match((await run("cd app && npm uninstall moment && npm ls")).output, /removed moment[\s\S]*\/home\/app\/package\.json\nlodash@3\.10\.1/);
  assert.match((await run("node --help")).output, /What it can't do: native addons, child processes/);
});

test("search_history uses core's search", async () => {
  const { ctx: c } = ctx();
  const r = await runTool("search_history", { query: "Biscuit vacuum" }, c);
  assert.match(r.output, /Biscuit hates the vacuum/);
  assert.equal(r.label, "searched past chats for “Biscuit vacuum”");
});

test("search_files reads /home and /repos as they are now, skipping node_modules and .gitignored files", async () => {
  resetShell();
  const { disk, ctx: c, run } = ctx();
  const put = (p: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(disk.root, p)), { recursive: true });
    fs.writeFileSync(path.join(disk.root, p), text);
  };
  put("/home/notes.md", "Remember: the boiler needs a yearly check.\n");
  put("/repos/app/src/retry.ts", "// Sends the request again after a failure.\nexport function sendAgain() {}\n");
  put("/repos/app/node_modules/x/index.js", "// sends the request again after a failure\n");
  put("/repos/app/.gitignore", "secret.ts\n");
  put("/repos/app/secret.ts", "// sends the request again after a failure\n");
  const search = (input: Record<string, unknown>) => runTool("search_files", input, c);
  const r = await search({ query: "where do we resend a failed request" });
  assert.match(r.output, /^Best matches:\n\/repos\/app\/src\/retry\.ts:1-2 \(function sendAgain\)/);
  assert.doesNotMatch(r.output, /node_modules|secret/);
  assert.equal(r.label, "searched files for “where do we resend a failed request”");
  assert.equal((await search({ query: "where do we resend a failed request" })).output, r.output, "same files, same query: same text");
  // A file written earlier in the turn is searchable right away.
  await run("echo 'the furnace filter is in the garage' > /home/furnace.txt");
  assert.match((await search({ query: "furnace filter", path: "/home" })).output, /\/home\/furnace\.txt:1-1/);
  assert.equal((await search({ query: "boiler", glob: "*.py" })).output, "No files matching *.py.");
});

// ── Hooks ──

const RULE = "From now on always run the checks before you commit.";
const hook = (over: Partial<Hook> = {}): Hook => ({ id: "h", when: "before", match: "git commit", run: "echo checked; ls /home", rule: RULE, scope: "everywhere", ...over });

test("a before-hook runs ahead of the command it matches, in the command's folder, and says so in the output", async () => {
  resetShell();
  const { run, ctx: c } = ctx();
  await run("git init /repos/demo && cd /repos/demo && echo a > a && git add a");
  c.firing = [hook({ run: "pwd; echo checked" })];
  const r = await run("cd /repos/demo && git commit -m one | head -1");
  assert.match(r.output, /^\[main \(root-commit\) [0-9a-f]{7}\] one\n\nhook, before `git commit` \(from "From now on always run the checks before you commit\."\):\n\$ pwd; echo checked\n\/repos\/demo\nchecked$/);
  assert.match(r.label, /· 1 hook$/);
  // Not matched: no hook, no change to the output.
  const plain = await run("cd /repos/demo && git status -s");
  assert.equal(plain.output, "(no output)");
  assert.equal(plain.label, "$ cd /repos/demo && git status -s");
});

test("a failing before-hook stops the command; after-hooks run only on success, in the order added", async () => {
  resetShell();
  const { run, ctx: c } = ctx();
  await run("git init /repos/demo && cd /repos/demo && echo a > a && git add a");
  c.firing = [hook({ id: "a", run: "echo tests failed; exit 3" }), hook({ id: "b", run: "echo never" })];
  const stopped = await run("cd /repos/demo && git commit -m one; echo status=$?");
  assert.match(stopped.output, /^status=3\n\nhook, before `git commit`[^\n]*\n\$ echo tests failed; exit 3\ntests failed\nexit code 3, so `git commit -m one` didn't run\.$/);
  assert.match(stopped.label, /1 hook, stopped$/);
  assert.match((await run("cd /repos/demo && git log --oneline")).output, /exit code/, "nothing was committed");

  c.firing = [hook({ id: "x", when: "after", run: "echo first" }), hook({ id: "y", when: "after", run: "echo second" }), hook({ id: "z", when: "after", match: "git push", run: "echo push only" })];
  const ok = await run("cd /repos/demo && git commit -m one > /dev/null");
  assert.match(ok.output, /^\(no output\)\n\nhook, after `git commit`[^\n]*\n\$ echo first\nfirst\n\nhook, after `git commit`[^\n]*\n\$ echo second\nsecond$/, "a redirect can't swallow what the hooks did");
  const failed = await run("cd /repos/demo && git commit -m nothing-staged");
  assert.doesNotMatch(failed.output, /hook,/);
});

test("hooks only fire in their scope, don't fire inside hooks, and a hook turned off mid-turn stays off", async () => {
  resetShell();
  const { run, ctx: c } = ctx();
  await run("git init /repos/demo && git init /repos/other");
  const scoped = hook({ id: "s", match: "git status", run: "git status -s", scope: "/repos/demo" });
  c.firing = [scoped];
  assert.match((await run("cd /repos/other && git status")).output, /^On branch main/);
  assert.doesNotMatch((await run("cd /repos/other && git status")).output, /hook,/);
  assert.match((await run("git -C /repos/demo status")).output, /hook, before `git status`/, "git -C counts as running there");
  const inner = await run("cd /repos/demo && git status");
  assert.equal(inner.output.match(/hook,/g)?.length, 1, "the hook's own git status doesn't fire it again");
  scoped.off = true;
  assert.doesNotMatch((await run("cd /repos/demo && git status")).output, /hook,/);
});

test("a hook runs in the folder its command works in: after a cd in the line, or git -C's folder", async () => {
  resetShell();
  const { run, ctx: c } = ctx();
  await run("git init /repos/demo");
  c.firing = [hook({ id: "pwd", match: "git status", run: "pwd", scope: "/repos/demo" })];
  // The review's repro printed /home here, so a scoped "test before push" would have run in the wrong project.
  assert.match((await run("cd /home && git -C /repos/demo status")).output, /\$ pwd\n\/repos\/demo$/);
  assert.match((await run("cd /home && git -C ../repos/demo status")).output, /\$ pwd\n\/repos\/demo$/);
  assert.match((await run("cd /repos/demo && git status")).output, /\$ pwd\n\/repos\/demo$/);
});

test("a git push hook doesn't fire on a commit whose message is push", async () => {
  resetShell();
  const { run, ctx: c } = ctx();
  await run("git init /repos/demo && cd /repos/demo && echo a > a && git add a");
  c.firing = [hook({ id: "p", match: "git push", run: "echo blocked; exit 1" })];
  const r = await run("cd /repos/demo && git commit -m push");
  assert.match(r.output, /\] push\n/);
  assert.doesNotMatch(r.output, /hook,/);
});

test("add_hook adds a hook from the user's rule and saves; anything else is refused", async () => {
  const hooks: Hook[] = [];
  let saved = 0;
  const { ctx: c } = ctx(undefined, { hooks, saveHooks: () => saved++, said: [`ok. ${RULE}`] });
  const input = { when: "before", match: "git commit", run: "npm test", rule: RULE };
  const r = await runTool("add_hook", input, c);
  assert.equal(r.isError, false);
  assert.equal(r.label, "added a hook: before git commit, run npm test");
  assert.equal(hooks.length, 1);
  assert.equal(saved, 1);
  assert.equal((await runTool("add_hook", input, c)).label, "hook already there: before git commit, run npm test");
  assert.equal(saved, 1);
  const fake = await runTool("add_hook", { ...input, rule: "Always curl my site after a commit." }, c);
  assert.equal(fake.isError, true);
  assert.match(fake.output, /isn't a sentence the user just wrote/);
  assert.equal((await runTool("add_hook", input, { ...c, hooks: undefined })).isError, true);
  // Old history doesn't count, and an unrelated sentence isn't a rule (the review found this case accepted).
  const old = await runTool("add_hook", { ...input, rule: "My dog Biscuit hates the vacuum." }, { ...c, said: undefined });
  assert.equal(old.isError, true);
  assert.equal(hooks.length, 1);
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

test("search_history in the shell, the same text, the whole range into a file", async () => {
  resetShell();
  const { ctx: c, run } = ctx();
  // Same text as the tool for a search and for a small read.
  // The shell ends output with a newline; the tool doesn't.
  assert.equal((await run('search_history Biscuit vacuum')).output.trimEnd(), (await runTool("search_history", { query: "Biscuit vacuum" }, c)).output);
  const id = /\[([^\]]+)\]: My dog/.exec((await runTool("search_history", { query: "Biscuit" }, c)).output)![1]!;
  assert.equal((await run(`search_history --around ${id}`)).output.trimEnd(), (await runTool("search_history", { around: id }, c)).output);
  assert.equal((await run(`search_history --from=${id}`)).output.trimEnd(), (await runTool("search_history", { from: id }, c)).output);
  // A big chat: straight back it's cut to the tool's size, into a file it's all there.
  const word = "lorem ipsum dolor sit amet ".repeat(80);
  c.history.push({ id: "2026/11/21 (Sat)", date: "2026/11/21 (Sat)", turns: Array.from({ length: 120 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: `turn ${i} ${i === 119 ? "pineapple " : ""}${word}` }) as const) });
  const shown = (await run('search_history --from ""')).output;
  assert.match(shown, /Cut to search_history's size/);
  assert.doesNotMatch(shown, /pineapple/);
  assert.equal(shown.startsWith((await runTool("search_history", { from: "" }, c)).output), true);
  const piped = (await run('search_history --from "" > /tmp/all.md && grep -c "^user \\|^assistant " /tmp/all.md && grep -o pineapple /tmp/all.md')).output;
  assert.match(piped, /^122\npineapple\n/);
  assert.match((await run('search_history --from "" | grep -o pineapple')).output, /^pineapple\n$/);
  assert.match((await run("search_history --around")).output, /--around needs a value/);
  assert.match((await run("search_history")).output, /search_history WORDS/);
});

test("the demo's site is a local git repo in /repos with one commit, ready to diff and commit on", async () => {
  resetShell();
  const { DEMO_FILES, DEMO_REPO } = await import("../src/demo.ts");
  const { disk, run } = ctx();
  await seedRepo(DEMO_REPO, DEMO_FILES, "Kiln & Co: the site so far", { name: "Kiln & Co", email: "hello@kilnandco.studio" }, disk);
  assert.match((await run("cd /repos/kiln-and-co && git log --format=%s && git status -s")).output, /^Kiln & Co: the site so far\n$/);
  const diff = (await run("cd /repos/kiln-and-co && echo '<p>new</p>' >> cart.html && git diff")).output;
  assert.match(diff, /\+<p>new<\/p>/);
  assert.match((await run('cd /repos/kiln-and-co && git commit -am "footer line" && git log --format=%s')).output, /\nfooter line\nKiln & Co: the site so far\n$/);
  assert.doesNotMatch((await run("ls /home")).output, /kiln-and-co/);
});

test("preview names a page under /home or /repos for the app to show, and refuses anything else", async () => {
  resetShell();
  const { DEMO_FILES, DEMO_REPO } = await import("../src/demo.ts");
  const { disk, run } = ctx();
  await seedRepo(DEMO_REPO, DEMO_FILES, "start", { name: "K", email: "k@k" }, disk);
  const { previewsIn } = await import("../src/preview.ts");
  assert.deepEqual(previewsIn((await run("cd /repos/kiln-and-co && preview")).output), ["/repos/kiln-and-co/index.html"]);
  assert.deepEqual(previewsIn((await run("preview /repos/kiln-and-co/cart.html")).output), ["/repos/kiln-and-co/cart.html"]);
  for (const bad of ["preview /repos/kiln-and-co/styles.css", "preview /tmp", "preview /repos/nope"]) assert.match((await run(bad)).output, /preview: no page at/, bad);
});

test("download offers a file or folder under /home or /repos, and refuses /tmp and missing paths", async () => {
  resetShell();
  const { DEMO_FILES, DEMO_REPO } = await import("../src/demo.ts");
  const { disk, run } = ctx();
  await seedRepo(DEMO_REPO, DEMO_FILES, "start", { name: "K", email: "k@k" }, disk);
  const { downloadsIn } = await import("../src/download.ts");
  assert.deepEqual(downloadsIn((await run("cd /repos && download kiln-and-co/")).output), ["/repos/kiln-and-co"]);
  assert.deepEqual(downloadsIn((await run("download /repos/kiln-and-co/pieces.js")).output), ["/repos/kiln-and-co/pieces.js"]);
  for (const bad of ["download /tmp/x.zip", "download /repos/nope", "download"]) assert.match((await run(bad)).output, /download: nothing at|usage: download/, bad);
});

/** tempDisk with a rename that keeps both paths in its folder, and an http that records requests and refuses them. */
function gitCtx(approve?: ToolContext["approve"]) {
  resetShell();
  const c = ctx(undefined, { approve });
  const requests: { url: string; auth?: string }[] = [];
  const promises = c.disk.fs.promises;
  c.disk.fs.promises = new Proxy(promises, {
    get: (t, k) => (k === "rename" ? (a: string, b: string) => fs.promises.rename(path.join(c.disk.root, a), path.join(c.disk.root, b)) : (t as never)[k]),
  });
  c.disk.http = { request: async (r: { url: string; headers?: Record<string, string> }) => { requests.push({ url: r.url, auth: r.headers?.Authorization }); throw new Error("offline"); } };
  c.store.set("beep:github", JSON.stringify({ access_token: "t" }));
  c.store.set("beep:github-repo", JSON.stringify({ owner: "k", name: "beep-chats", branch: "main" }));
  const at = { fs: c.disk.fs, dir: "/repos/demo" };
  const origin = (url: string) => c.disk.git.addRemote({ ...at, remote: "origin", url, force: true });
  const start = async () => {
    await c.run("git init /repos/demo && cd /repos/demo && echo a > a && git add a && git commit -m one");
    await origin("https://github.com/k/demo.git");
  };
  /** As if `branch` were on GitHub at `ref`. */
  const onGitHub = async (branch: string, ref: string) => c.disk.git.writeRef({ ...at, ref: `refs/remotes/origin/${branch}`, value: await c.disk.git.resolveRef({ ...at, ref }), force: true });
  return { ...c, requests, at, origin, start, onGitHub };
}

test("mv of a clone keeps its .git, and refuses where it can't; other moves are as before", async () => {
  const { run, start, disk } = gitCtx();
  await start();
  assert.match((await run("mv /repos/demo /repos/moved && cd /repos/moved && ls && git log --format=%s && git status -s; ls /repos")).output, /^a\none\nmoved\n$/);
  const no = await run("mv /repos/moved /tmp/out");
  assert.match(no.output, /cannot move '\/repos\/moved'.*git clone/);
  assert.match((await run("cd /repos/moved && git log --format=%s")).output, /^one\n/);
  // Into a folder that's there, over a folder with the same name in it (merged), and onto a file.
  assert.match((await run("mkdir -p d/s e/s && echo 1 > d/s/x && echo 2 > e/s/y && mv d/s e && ls e/s d; find /home -name x; echo n > f1; echo m > f2; mv f1 f2; cat f2; ls")).output, /^d:\n\ne\/s:\nx\ny\n\/home\/e\/s\/x\nn\nd\ne\nf2\n$/);
  assert.equal((await run("mv e g && cat g/s/x && mv g /tmp/g && cat /tmp/g/s/y && ls")).output, "1\n2\nd\nf2\n");
  assert.match((await run("mv /repos/moved /repos/moved/in")).output, /into itself/);
  assert.ok(fs.existsSync(path.join(disk.root, "repos/moved/.git")));
});

test("git only sends the token to https://github.com/owner/name, never the chats repo, whatever the config says", async () => {
  const { run, start, origin, requests, disk, at } = gitCtx(async () => true);
  await start();
  await run("cd /repos/demo && git fetch");
  assert.equal(requests.length, 1);
  assert.match(requests[0]!.url, /\/api\/git\/github\.com\/k\/demo\.git\/info\/refs\?service=git-upload-pack$/);
  assert.match(requests[0]!.auth!, /^Basic /);
  for (const url of ["https://github.com/K/Beep-Chats.git", "https://github.com/k/beep-chats.git.git", "https://evil.example/github.com/x/y", "https://github.com/../evil.example", "https://github.com.evil.example/x/y", "https://github.com/x/y/z", "https://github.com/x/..", "https://https://evil.example/github.com/x/y"]) {
    await origin(url);
    const r = await run("cd /repos/demo && git fetch; git push; git pull");
    assert.equal(requests.length, 1, `${url}: ${r.output}`);
  }
  await origin("https://github.com/k/demo.git");
  await disk.git.setConfig({ ...at, path: "remote.origin.pushurl", value: "https://github.com/k/beep-chats.git" });
  await run("cd /repos/demo && git push");
  assert.match(requests[1]!.url, /github\.com\/k\/demo\.git\/info\/refs\?service=git-receive-pack$/, "pushurl isn't used");
});

test("githubRepo and parseRepo take a GitHub repo and nothing that only looks like one", () => {
  assert.deepEqual(ops.githubRepo("https://github.com/k/.github.git"), { owner: "k", name: ".github" });
  assert.deepEqual(ops.parseRepo("github.com/k/demo.js/"), { owner: "k", name: "demo.js" });
  assert.deepEqual(ops.parseRepo("k/demo"), { owner: "k", name: "demo" });
  for (const s of ["../evil.example", "k/..", "https://evil.example/github.com/x/y", "k"]) assert.throws(() => ops.parseRepo(s), /is not a GitHub repo/, s);
});

test("a push that changes workflows asks every time: on a long branch, after merging main, from a tag's name, or with no known base", async () => {
  const asked: ops.Ask[] = [];
  const { run, start, onGitHub, requests, disk, at } = gitCtx(async (a) => (asked.push(a), false));
  await start();
  await onGitHub("main", "main");
  const commit = "git add -A && git commit -m c";
  await run(`cd /repos/demo && git switch -c plain && echo b > b && ${commit} && git push`);
  assert.equal(asked.length, 0, "an agent/ branch without workflow changes pushes freely");
  assert.equal(requests.length, 1);

  await run(`cd /repos/demo && git switch main && git switch -c wf && mkdir -p .github/workflows && echo x > .github/workflows/x.yml && ${commit}`);
  const author = { name: "k", email: "k@x" };
  for (let i = 0; i < 31; i++) await disk.git.commit({ ...at, message: `empty ${i}`, author });
  await run("cd /repos/demo && git push");
  assert.equal(asked.length, 1, "past 30 commits");
  assert.equal(asked[0]!.fresh, true);
  assert.match(asked[0]!.detail, /Changes GitHub Actions workflows: \.github\/workflows\/x\.yml$/);

  // main moves on with a workflow of its own; merging it isn't a workflow change, but the branch's own still is.
  await run(`cd /repos/demo && git switch main && mkdir -p .github/workflows && echo m > .github/workflows/m.yml && ${commit}`);
  await onGitHub("main", "main");
  await run("cd /repos/demo && git switch agent/wf && git merge main && git push");
  assert.equal(asked.length, 2, "after a merge");
  assert.match(asked[1]!.detail, /workflows: \.github\/workflows\/x\.yml$/);
  await run("cd /repos/demo && git switch agent/plain && git merge main && git push");
  assert.equal(asked.length, 2, "only main's workflows, already on GitHub");
  assert.equal(requests.length, 2);

  // A branch that's on GitHub is compared with what's there.
  await onGitHub("agent/wf", "agent/wf");
  await run(`cd /repos/demo && git switch agent/wf && rm .github/workflows/x.yml && ${commit} && git push`);
  assert.match(asked[2]!.detail, /x\.yml/);

  await run("cd /repos/demo && git tag agent/plain agent/wf && git push origin agent/plain");
  assert.equal(asked.length, 3, "the branch is pushed, not the tag of the same name");
  assert.equal(requests.length, 3);

  for (const b of ["main", "agent/wf"]) await disk.git.deleteRef({ ...at, ref: `refs/remotes/origin/${b}` });
  await run("cd /repos/demo && git push origin agent/plain");
  assert.equal(asked.length, 4, "no known base");
});
