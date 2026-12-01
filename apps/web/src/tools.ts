// The model's tools, after Squiggle's (github.com/KealJones/squiggle, app/src/tools/bash.js): one `bash` tool on
// just-bash (a bash interpreter in TypeScript), with custom commands for what a shell in a browser can't do on its
// own. Plus core's lookups (search_history, recall, read_registers, resolve_reference: the ones the packet uses),
// search_files (core's file search over /home and /repos), remember (core's interest notes) and Anthropic's own web
// search and fetch.
//
// Files (workspace.ts): /home and /repos (git clones) are kept in this browser (IndexedDB) between chats; /tmp and
// the rest live for the page. git and gh are Squiggle's (gitcli.js, ghcli.js) on isomorphic-git and Beep's GitHub sign-in.

import { addHook, canHook, commandDir, FileIndexCache, firingHooks, hookCommand, jobStarted, jobStatus, recall, REMEMBER_TOOL, rememberResult, runLookup, searchFiles, searchHistory, type FileIndex, type FileSearchInput, type Embed, type Hook, type JobDesk, type Profile, type Session, type TurnLookups } from "@beep/core";
import { calculate } from "./calc.ts";
import { ESM, findDeps, globalsFor, link, servedVersion, splitSpec, usesModules, type Loader } from "./esm.ts";
import { FS_SPECS, fsCall, fsPromisesShim, fsShim, snapshot, SNAP_LIMITS, type FsLike } from "./nodefs.ts";
import { drive, WORKER_SRC, type Job, type OnFs } from "./runner.ts";
import * as GH from "./github.ts";
import { runGit } from "./gitcli.js";
import { runGh } from "./ghcli.js";
import * as ops from "./gitops.ts";
import { followLinks, normalize, openDisk, resolve, WorkspaceFs, written, type Disk } from "./workspace.ts";

/** Where /home used to be kept (a path → text map in localStorage). Read once to move the files to the disk, then removed. */
export const FILES_KEY = "beep:files";

// The tool definitions live in core, so the evals offer the same ones.
export { BASH_DESCRIPTION, toolDefs } from "@beep/core";

/** How long a background job may run; a command in the turn gets a minute. */
export const JOB_LIMIT_MS = 30 * 60_000;

export const HELP: Record<string, string> = {
  all: `Custom commands here (each has --help):
  git      real git on /repos/<name>: clone, status, add, commit, diff, log, show, branch, switch, merge, push, pull, …
  gh       GitHub's CLI: pr list/view/create/merge/…, issue …, repo …, run …, release …, api
  curl     curl URL: a web page as readable text (pipe it: curl URL | grep -i word)
  wiki     wiki NAME: what Wikipedia says about something
  node     node -e CODE or node file.js: run JavaScript with the shell's files, the network and esm.sh packages
  npm      npm install <pkg>: pin a package's exact esm.sh version in package.json for node (nothing downloads)
  bc       echo "5*5/129" | bc -l: maths with decimals and %
Everything else is ordinary bash: cat, ls, grep, sed, awk, find, head, tail, wc, sort, jq, pipes, loops.
Files: /home (kept in this browser between chats), /repos/<name> (git clones, kept too), /tmp (this page only).
To find where something is handled, use the search_files tool first: one ranked call finds code by what it does or
its name. Use grep -rn when you need every line with some exact text, or output to pipe into another command.
For a web search use the web_search tool; for a page curl can't reach, the web_fetch tool.`,
  git: `git: real git on clones in /repos/<name> (cd there first, or git -C /repos/<name> …).
  git clone owner/name (or a github.com URL) clones into /repos/<name>. Public repos clone signed out;
  private ones and pushes need GitHub sign-in in Settings.
  Staging works as usual: git add, then git commit -m "…" (or git commit -am "…" for tracked files).
  Not here: rebase, revert, reflog, bisect, submodules, force pushes, deleting branches on GitHub.
  clone <owner/name>   init   status [-s] [-b]   add <paths>|.|-A|-u   rm [-r] [--cached]   mv
  commit [-m] [-a] [--amend] [--no-edit] [--allow-empty] [-F file]
  diff [--cached] [<rev>] [<a>..<b>] [<a>...<b>] [--stat|--name-only|--name-status|--numstat] [-- paths]
  log [-n N] [--oneline] [--stat] [-p] [--author=] [--grep=] [--since=] [--format=…] [<a>..<b>] [-- path]
  show [<rev>] [--stat] [--name-only]   show <rev>:<path>   blame <file>   grep [-n] [-i] <pattern>
  branch [-a] [-r] [-v] [-vv] [--show-current] [<new>] [-d|-D <name>] [-m <new>]
  checkout <branch>|-b <new>|-- <paths>   switch <branch>|-c <new>   restore [--staged] [--source=<rev>] <paths>
  reset [--soft|--mixed|--hard] [<rev>]   reset -- <paths>   stash [push|pop|apply|list|drop|show|clear]
  merge <branch> [--ff-only] [--no-ff]   cherry-pick <commit>   apply [-R] [--check] <patch>
  fetch   pull   push [-u] [origin <branch>]   remote -v   rev-parse [--short] [--abbrev-ref] <rev>
  tag [-a] [-m] [-d]   config user.name   clean -n|-f [-d]   ls-files   ls-tree   cat-file -p   shortlog -sn   describe
  New branches get the agent/ prefix: pushing them needs no OK; pushing any other branch asks the user.`,
  gh: `gh: GitHub's CLI for the repo you're in (or -R owner/name). --json fields and --jq work. Needs GitHub sign-in.
  pr list [--state open|closed|merged|all] [--author @me] [--head b] [--base b] [-L n]
  pr view [<n>|<branch>] [--comments]   pr diff [<n>] [--name-only]   pr checks [<n>]   pr status
  pr create --title "…" [--body "…"|--fill] [--base main] [--head b] [--draft] [--label x] [--reviewer u]
  pr edit <n> [--title] [--body] [--base] [--add-label] [--add-reviewer]   pr comment <n> --body "…"
  pr review <n> --approve|--comment|--request-changes [--body]   pr ready <n>   pr checkout <n>
  pr close <n> [--comment "…"] [--delete-branch]   pr reopen <n>   pr merge <n> [--merge|--squash|--rebase] [--delete-branch]
  issue list|view|create|edit|comment|close|reopen   (same flags as pr; close --reason "not planned")
  repo list   repo view [owner/name]   repo clone <owner/name>   browse
  run list [--branch b] [--workflow f]   run view [<id>] [-v]   run rerun <id> [--failed]   workflow list
  release list   release view [<tag>]   search repos|issues|prs <words>   auth status
  api <path> [-X METHOD] [-f k=v] [-F k=v] [--jq expr] [--paginate]   ({owner} {repo} {branch} fill in)
  Asks the user first: pr merge, deleting a branch, any gh api call that isn't a read.`,
  curl: `curl URL: fetch a web page and print it as readable text (not HTML). GET only.
  Many sites refuse requests from a browser page; use the web_fetch tool for those.
  curl https://example.com | grep -i -m5 word     find a line without reading the whole page`,
  wiki: `wiki NAME: the opening of the best-matching Wikipedia articles, with their links.   wiki "Emma Stone"`,
  node: `node -e "CODE" | node file.js [args] | echo CODE | node: run JavaScript in a Worker in this page and print
  its console output (and, for plain code, the last expression's value). Like Node, it waits for timers, callbacks
  and requests to finish, up to 30 seconds.
  What it can do:
  - Files: node:fs reads and writes any of the shell's files (/home, /repos, /tmp), like any other command.
    fs/promises and callbacks work on every file, live. Sync calls (readFileSync, writeFileSync, appendFileSync,
    existsSync, statSync, readdirSync, mkdirSync, rmSync, renameSync, copyFileSync, cpSync, …) work on a copy taken
    when node starts: the folder node ran in, the script's folder, /tmp and every file it imports (up to
    ${SNAP_LIMITS.entries} files, ${SNAP_LIMITS.bytes >> 20} MB). Their changes are saved to the shell's files before node returns.
    A sync read outside that copy says so; use fs.promises there. No file descriptors or streams (openSync,
    createReadStream).
  - Network: fetch works (for sites that allow requests from a browser page).
  - Packages: import or require them; they load from esm.sh at the exact version in the nearest package.json (npm
    install pins one). A package that isn't there loads its latest version, and node says which one it got.
    ./relative files come from the shell's files; Node's own modules (path, events, util, crypto, …) are
    esm.sh's browser versions; process.argv, process.env and Buffer are there.
  What it can't do: native addons, child processes (child_process, or running npm, npx, tsc, vitest), servers that
  listen, or a real node_modules. For a real tsc or test run, push a branch and watch CI (gh run list, gh run view).`,
  npm: `npm install <pkg>[@range] … [-D]   npm uninstall <pkg> …   npm ls
  Nothing is downloaded: install asks esm.sh which version it serves for the range (latest if none) and writes
  that exact version into the nearest package.json (making one here if there's none); node then loads exactly that
  version. No node_modules, no install scripts, no npm run or npx.`,
  bc: `echo "EXPR" | bc -l   (or bc "EXPR"): maths with decimals; also 15% of 240, $1,200 * 3, sqrt(2).
  bash's own $((…)) is whole numbers only.`,
};

export interface ToolContext {
  history: Session[];
  profile: Profile;
  /** localStorage in the browser, a Map in tests: the GitHub sign-in, and the old /home (moved to the disk once). */
  store?: Pick<Storage, "getItem" | "setItem"> & Partial<Pick<Storage, "removeItem">>;
  /** Where /home and /repos are kept; the browser's LightningFS when left out. */
  disk?: Disk;
  fetch?: typeof fetch;
  embed?: Embed;
  /** Asks the user before a push to a branch that isn't agent/, a PR merge or a GitHub API write. Absent: those are refused. */
  approve?: (ask: ops.Ask) => Promise<boolean>;
  /** This turn's search_history (core's messagePrompt), so a prefetched call and the model's own agree word for word. */
  search?: (query: string, limit?: number) => string;
  /** This turn's read_registers and resolve_reference (core's messagePrompt), so they read what the packet read. */
  registers?: TurnLookups["registers"];
  resolve?: TurnLookups["resolve"];
  /** The chat's hooks, which add_hook adds to. Absent: add_hook isn't available. */
  hooks?: Hook[];
  /** Keeps the hooks after add_hook changes them. */
  saveHooks?: () => void;
  /** The hooks this bash call may fire, already through the permission check (chat.ts). No others fire. */
  firing?: Hook[];
  /** The user messages an add_hook rule may come from (core's ruleSources). None: add_hook refuses every rule. */
  said?: string[];
  /** This turn's place in the job registry (core's Jobs.at); without it, a bash call asking for the background is refused. */
  jobs?: JobDesk;
  /**
   * Asks the user about a background job's GitHub write, away from the turn (it may come long after the turn ended),
   * until `signal` aborts. Absent: a job's GitHub writes are refused.
   */
  approveJob?: (jobId: string, ask: ops.Ask, signal: AbortSignal) => Promise<boolean>;
}

/** One index cache per disk, so a turn only rereads the files that changed since the last one. */
const fileCaches = new WeakMap<Disk, FileIndexCache>();

/**
 * The search index over /home and /repos, read from the shell's disk (core skips .git, node_modules, build output,
 * binaries and .gitignored files); none when there's no disk (Node without a test disk) or it can't be read.
 */
export async function fileIndex(disk?: Disk, store?: ToolContext["store"]): Promise<FileIndex | undefined> {
  try {
    if (!disk && typeof indexedDB === "undefined") return undefined;
    disk ??= await openDisk();
    await migrate(disk, store ?? globalThis.localStorage);
    let cache = fileCaches.get(disk);
    if (!cache) fileCaches.set(disk, (cache = new FileIndexCache()));
    return await cache.load(disk.fs.promises);
  } catch {
    return undefined;
  }
}

/** The tool's input as the model sent it: a query, and a path and glob when given. */
export function filesInput(input: Record<string, unknown>): FileSearchInput {
  const out: FileSearchInput = { query: String(input.query ?? "") };
  if (typeof input.path === "string" && input.path.trim()) out.path = input.path;
  if (typeof input.glob === "string" && input.glob.trim()) out.glob = input.glob;
  return out;
}

/** "searched files for “x” in /repos/a (*.ts)", for the chat. */
export function filesLabel(input: FileSearchInput): string {
  const where = [input.path && ` in ${input.path}`, input.glob && ` (${input.glob})`].filter(Boolean).join("");
  return `searched files for “${input.query.replace(/\s+/g, " ").slice(0, 60)}”${where}`;
}

export interface ToolRun {
  /** What the model gets back. */
  output: string;
  isError: boolean;
  /** One line for the chat, like "$ ls /home". */
  label: string;
}

export async function runTool(name: string, input: Record<string, unknown>, ctx: ToolContext): Promise<ToolRun> {
  if (name === "search_history") {
    const query = String(input.query ?? "");
    return { output: ctx.search ? ctx.search(query) : searchHistory(ctx.history, query, ctx.profile, ctx.embed), isError: false, label: `searched past chats for “${query}”` };
  }
  if (name === "recall") {
    const search = ctx.search ?? ((query: string, limit: number) => searchHistory(ctx.history, query, { ...ctx.profile, searchResults: limit }, ctx.embed));
    return { output: recall(search, input.gaps, ctx.profile.searchResults), isError: false, label: `recalled ${gapList(input.gaps)}` };
  }
  if (name === "search_files") {
    const args = filesInput(input);
    // The index as the files are now, not as the turn began: a clone or edit earlier in the turn is searchable. With
    // nothing changed it's the same index the prefetched call used, so the same query gets the same text.
    const output = searchFiles(await fileIndex(ctx.disk, ctx.store), args, ctx.profile);
    return { output, isError: false, label: filesLabel(args) };
  }
  // read_registers and resolve_reference, through core's dispatch, the way the evals run them.
  const looked = runLookup(name, input, { registers: ctx.registers, resolve: ctx.resolve });
  if (looked !== undefined) {
    const label = name === "read_registers" ? (input.kind ? `read the ${input.kind} register` : "read the registers") : `checked what ${input.message ? `“${input.message}”` : "the message"} points at`;
    return { output: looked, isError: false, label };
  }
  if (name === "add_hook") {
    if (!ctx.hooks) return { output: "Hooks aren't available here.", isError: true, label: "add_hook" };
    const r = addHook(ctx.hooks, input, ctx.said ?? []);
    if ("error" in r) return { output: r.error, isError: true, label: "couldn't add a hook" };
    if (r.added) ctx.saveHooks?.();
    return { output: r.text, isError: false, label: `${r.added ? "added a hook" : "hook already there"}: ${r.hook.when} ${r.hook.match}, run ${r.hook.run}` };
  }
  if (name === "job_status")
    return ctx.jobs
      ? { output: jobStatus(ctx.jobs, input), isError: false, label: input.id ? `checked background job ${input.id}` : "checked background jobs" }
      : { output: "Background jobs aren't available here.", isError: true, label: "job_status" };
  if (name === "bash" && input.background === true) return background(String(input.command ?? "").trim(), ctx);
  if (name === "bash") return bash(String(input.command ?? "").trim(), ctx);
  // The call is the note: once the turn is saved, remembered.ts reads it back from the turn's tool record.
  if (name === REMEMBER_TOOL.name) return { ...rememberResult(input), label: `remembered “${input.topic ?? ""}: ${input.value ?? ""}”` };
  return { output: `No tool named ${name}.`, isError: true, label: name };
}

/** A recall call's gaps as one line: “a”, “b”. */
export const gapList = (gaps: unknown) =>
  (Array.isArray(gaps) ? gaps : [gaps]).filter((g) => typeof g === "string" && g.trim()).map((g) => `“${g}”`).join(", ") || "nothing";

// ── The shell ────────────────────────────────────────────────────────────

type JustBash = typeof import("just-bash/browser");
let lib: Promise<JustBash> | null = null;
/** The page's /tmp and directory links. */
let tmpFs: InstanceType<JustBash["InMemoryFs"]> | null = null;
const links = new Map<string, string>();

export const SHELL_GONE =
  "The shell couldn't load its code. That usually means Beep was updated while this tab was open, so the old file is gone. Tell the user to reload the page and send the message again.";

/**
 * The shell's code. A failed load isn't kept, so the next call tries again, and one retry happens right away. The page
 * calls this once it's loaded (warmShell), so a tab open across a deploy already has it instead of asking for a file
 * the deploy removed.
 */
export async function loadShell(): Promise<JustBash> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await (lib ??= import("just-bash/browser"));
    } catch (e) {
      lib = null;
      if (attempt) throw Object.assign(new Error(SHELL_GONE), { cause: e });
    }
  }
}

/** Loads the shell's code in the background once the page is idle. */
export const warmShell = () => void loadShell().catch(() => {});

/** Outputs saved under /tmp/out this page. */
let savedOutputs = 0;

/**
 * Keeps a tool output too big for a small window whole in /tmp/out/<n>.txt, where the shell can grep, sed and tail it
 * (core's fitOutput gives the model its start and end and the path). Lives for the page, like the rest of /tmp.
 */
export async function saveOutput(text: string): Promise<string> {
  const L = await loadShell();
  tmpFs ??= new L.InMemoryFs({ "/tmp/.keep": "" });
  await tmpFs.mkdir("/tmp/out", { recursive: true });
  const path = `/tmp/out/${++savedOutputs}.txt`;
  await tmpFs.writeFile(path, text);
  return path;
}

/** Forget the page's /tmp and links (after Delete everything or an import). */
export function resetShell() {
  savedOutputs = 0;
  tmpFs = null;
  links.clear();
  written.clear();
}

/** Moves the files /home used to keep in localStorage onto the disk, once. */
async function migrate(disk: Disk, store: ToolContext["store"]) {
  const saved = store?.getItem(FILES_KEY);
  if (!saved) return;
  let files = {};
  try {
    files = JSON.parse(saved);
  } catch {
    // Unreadable: nothing to move.
  }
  await writeHome(disk, files);
  store?.removeItem?.(FILES_KEY);
}

async function writeHome(disk: Disk, files: Record<string, string>) {
  for (const [p, text] of Object.entries(files)) {
    const path = normalize(p);
    if (!path.startsWith("/home/") || path.split("/").includes(".git") || typeof text !== "string") continue;
    await ops.mkdirp(disk.fs, path.slice(0, path.lastIndexOf("/")));
    await disk.fs.promises.writeFile(path, text, "utf8");
  }
  await disk.fs.promises.flush?.();
}

/** Every text file under /home, path → content (for the export). */
export async function homeFiles(disk?: Disk, store: ToolContext["store"] = globalThis.localStorage): Promise<Record<string, string>> {
  disk ??= await openDisk();
  await migrate(disk, store);
  const out: Record<string, string> = {};
  const walk = async (dir: string): Promise<void> => {
    for (const n of await disk.fs.promises.readdir(dir).catch(() => [])) {
      const p = `${dir}/${n}`;
      if ((await disk.fs.promises.stat(p)).isDirectory()) await walk(p);
      else out[p] = await disk.fs.promises.readFile(p, "utf8");
    }
  };
  await walk("/home");
  return out;
}

/** Puts these files in /home in place of what's there (an import). */
export async function replaceHome(files: Record<string, string>, disk?: Disk) {
  disk ??= await openDisk();
  await ops.rmrf(disk.fs, "/home");
  await writeHome(disk, files);
  resetShell();
}

/** Deletes /home and every clone in /repos (Delete everything). */
export async function clearFiles(disk?: Disk) {
  disk ??= await openDisk();
  await ops.rmrf(disk.fs, "/home");
  await ops.rmrf(disk.fs, "/repos");
  await disk.fs.promises.flush?.();
  resetShell();
}

const EMPTY_COMMAND = "The command was empty. Put the whole shell line in command, e.g. ls /home or man.";
const shellLabel = (command: string) => `$ ${command.replace(/\s+/g, " ").slice(0, 80)}`;

async function bash(command: string, ctx: ToolContext): Promise<ToolRun> {
  const label = shellLabel(command);
  if (!command) return { output: EMPTY_COMMAND, isError: true, label };
  const r = await shell(command, ctx, 60_000);
  if ("error" in r) return { output: r.error, isError: true, label };
  // The whole output, like Squiggle: keeping it short (head, grep, > /tmp/x) is the model's job.
  const head = [r.output, r.exitCode ? `exit code ${r.exitCode}` : ""].filter(Boolean).join("\n") || "(no output)";
  // What the hooks ran goes last, outside the command's own output, so a pipe or redirect can't swallow it.
  const ran = r.fired.length ? ` · ${r.fired.length} ${r.fired.length === 1 ? "hook" : "hooks"}${r.fired.some((f) => f.stopped) ? ", stopped" : ""}` : "";
  const output = withHooks(head, r.fired);
  return { output, isError: false, label: `${r.exitCode ? `${label} (exit ${r.exitCode})` : label}${ran}` };
}

/** A command's output with what its hooks ran after it. */
const withHooks = (output: string, fired: Fired[]) => (fired.length ? [output.trimEnd(), ...fired.map(hookReport)].join("\n\n") : output);

/** Starts the command as a background job and returns at once; the job's record is posted when it ends. */
function background(command: string, ctx: ToolContext): ToolRun {
  const label = `${shellLabel(command)} (background)`;
  if (!command) return { output: EMPTY_COMMAND, isError: true, label };
  if (!ctx.jobs) return { output: "Background jobs aren't available here. Run it without background.", isError: true, label };
  const job = ctx.jobs.start(command, async (stop, job) => {
    // Stop or the time limit ends the shell, and any ask it's waiting on.
    const signal = AbortSignal.any([stop, AbortSignal.timeout(JOB_LIMIT_MS)]);
    const approve = ctx.approveJob && ((ask: ops.Ask) => ctx.approveJob!(job.id, ask, signal));
    const r = await shell(command, { ...ctx, approve }, JOB_LIMIT_MS, signal);
    return "error" in r ? { output: r.error, exitCode: 1 } : { output: withHooks(r.output, r.fired), exitCode: r.exitCode };
  });
  return { output: jobStarted(job), isError: false, label: `${shellLabel(command)} (background job ${job.id})` };
}

/** Runs one command line in a fresh shell on the shared files: stdout, then stderr marked as such, and the exit code. */
async function shell(command: string, ctx: ToolContext, limitMs: number, signal?: AbortSignal): Promise<{ output: string; exitCode: number; fired: Fired[] } | { error: string }> {
  let L: JustBash;
  try {
    L = await loadShell();
  } catch (e) {
    return { error: (e as Error).message };
  }
  let disk: Disk;
  try {
    disk = ctx.disk ?? (await openDisk());
    await migrate(disk, ctx.store ?? globalThis.localStorage);
    await ops.mkdirp(disk.fs, "/home");
    await ops.mkdirp(disk.fs, "/repos");
  } catch (e) {
    return { error: `The shell's files couldn't open (this browser may block storage here): ${(e as Error)?.message ?? e}` };
  }
  tmpFs ??= new L.InMemoryFs({ "/tmp/.keep": "" });
  const fs = new WorkspaceFs(disk, tmpFs, links);
  await fs.refreshIndex();
  const hooks = hookRunner(L.defineCommand, ctx.firing ?? []);
  const sh = new L.Bash({ fs, cwd: "/home", env: { HOME: "/home" }, customCommands: [...commands(L.defineCommand, ctx, disk), hooks.command], executionLimits: { maxExecutionTimeMs: limitMs } } as never);
  let r: { stdout: string; stderr: string; exitCode: number };
  try {
    r = await sh.exec(hooks.wrappers + command, signal ? { signal } : undefined);
  } catch (e) {
    r = { stdout: "", stderr: String((e as Error)?.message ?? e), exitCode: 1 };
  }
  // LightningFS saves to IndexedDB after 500 ms idle; a reload inside that would lose the writes.
  await disk.fs.promises.flush?.().catch(() => {});
  return { output: [r.stdout, r.stderr && `stderr:\n${r.stderr}`].filter(Boolean).join("\n"), exitCode: r.exitCode, fired: hooks.fired };
}

// ── Hooks ────────────────────────────────────────────────────────────────

interface Fired {
  hook: Hook;
  /** The command it fired for, as its words. */
  argv: string[];
  result: Result;
  /** A before-hook that failed, so the command didn't run. */
  stopped: boolean;
}

/**
 * Runs hooks inside the shell, like git hooks. Each hooked command name gets a shell function that stands in for it:
 * it calls __hook before (stopping on a failure), runs the real command, then calls __hook after when it succeeded.
 * Being in the shell, it catches the command in a pipe, a loop or a subshell, in whatever folder it runs. __hook asks
 * core's firingHooks which hooks fire, and runs them in that folder. Hooks don't fire inside hooks.
 */
function hookRunner(defineCommand: JustBash["defineCommand"], hooks: Hook[]) {
  const fired: Fired[] = [];
  let busy = false;
  const names = [...new Set(hooks.map(hookCommand))].filter(canHook);
  const wrappers = names.map((n) => `${n}() { __hook before ${n} "$@" || return; command ${n} "$@" || return; __hook after ${n} "$@"; return 0; }; `).join("") + (names.length ? "\n" : "");
  const command = defineCommand("__hook", async (argv: string[], c: unknown) => {
    const { cwd, exec } = c as Ctx;
    const [when, ...cmd] = argv;
    const done = { stdout: "", stderr: "", exitCode: 0 };
    if (busy || (when !== "before" && when !== "after")) return done;
    // The folder the command works in (`cd` earlier in the line is already in cwd; `git -C dir` is dir): the hook's
    // scope is checked there, and it runs there.
    const dir = followLinks(commandDir(cmd, cwd), links);
    for (const hook of firingHooks(hooks, when, cmd, dir)) {
      let result: Result;
      busy = true;
      try {
        result = exec ? await exec(hook.run, { cwd: dir }) : fail("hooks can't run commands in this shell");
      } catch (e) {
        result = fail(String((e as Error)?.message ?? e));
      } finally {
        busy = false;
      }
      const stopped = when === "before" && result.exitCode !== 0;
      fired.push({ hook, argv: cmd, result, stopped });
      if (stopped) return { ...done, exitCode: result.exitCode };
    }
    return done;
  });
  return { wrappers, command, fired };
}

/** One hook's run, for the tool's output: which rule it came from, what it ran, what it said, and whether it stopped the command. */
function hookReport({ hook, argv, result, stopped }: Fired): string {
  const out = [result.stdout.trimEnd(), result.stderr.trim() && `stderr:\n${result.stderr.trimEnd()}`].filter(Boolean).join("\n");
  const end = stopped ? `exit code ${result.exitCode}, so \`${argv.join(" ")}\` didn't run.` : result.exitCode ? `exit code ${result.exitCode}` : "";
  return [`hook, ${hook.when} \`${hook.match}\` (from "${hook.rule}"):\n$ ${hook.run}`, out, end].filter(Boolean).join("\n");
}

// ── Custom commands ──────────────────────────────────────────────────────

type Result = { stdout: string; stderr: string; exitCode: number };
type Ctx = {
  stdin?: string;
  cwd: string;
  fs: { readFile(p: string): Promise<string>; writeFile(p: string, data: string): Promise<void>; resolvePath(base: string, p: string): string };
  exec?: (cmd: string, opts: { cwd: string; stdin?: string }) => Promise<Result>;
};
/** just-bash hands stdin over as bytes, one character each; git and gh read it as UTF-8 text. */
const utf8 = (s = "") => new TextDecoder().decode(Uint8Array.from(s, (c) => c.charCodeAt(0) & 255));

const say = (stdout: string): Result => ({ stdout: stdout.endsWith("\n") ? stdout : stdout + "\n", stderr: "", exitCode: 0 });
const fail = (stderr: string): Result => ({ stdout: "", stderr: stderr.endsWith("\n") ? stderr : stderr + "\n", exitCode: 1 });

/** The words of argv that aren't flags, and the value after any flag in `withValue`. */
export function flags(argv: string[], withValue: string[] = []) {
  const out: { _: string[]; [k: string]: string | boolean | string[] } = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const f = /^--?([\w-]+)$/.exec(argv[i]);
    if (f && withValue.includes(f[1]) && i + 1 < argv.length) out[f[1]] = argv[++i];
    else if (f) out[f[1]] = true;
    else out._.push(argv[i]);
  }
  return out;
}

function commands(defineCommand: JustBash["defineCommand"], ctx: ToolContext, disk: Disk) {
  const doFetch = ctx.fetch ?? fetch;
  const cmd = (name: string, run: (argv: string[], c: Ctx) => Promise<Result>) =>
    defineCommand(name, async (argv: string[], c: unknown) =>
      // git commit -h and git log -h aren't asking for help.
      (argv.includes("--help") || argv.includes("-h")) && !(name === "git" && ["commit", "log"].includes(argv[0]!)) ? say(HELP[name]!.trim()) : run(argv, c as Ctx),
    );

  // ── git and gh ──
  const store = ctx.store ?? globalThis.localStorage;
  const ghEnv: GH.Env = { store: { getItem: (k) => store.getItem(k), setItem: (k, v) => store.setItem(k, v), removeItem: (k) => store.removeItem?.(k) }, fetch: ctx.fetch };
  // The chats repo is never reachable from the shell (clone, push, gh by name, -R, search or API path).
  const chats = GH.savedRepo(ghEnv);
  const isStorage = (o: string, n: string) => Boolean(chats && o.toLowerCase() === chats.owner.toLowerCase() && n.toLowerCase() === chats.name.toLowerCase());
  const net = () => ({
    // The token goes with the first request (signed out, none: public repos still clone through the relay).
    http: {
      async request(req: { headers?: Record<string, string> }) {
        if (!Object.keys(req.headers ?? {}).some((k) => k.toLowerCase() === "authorization"))
          try {
            const a = await GH.gitAuth(ghEnv);
            req = { ...req, headers: { ...req.headers, Authorization: "Basic " + btoa(`${a.username}:${a.password}`) } };
          } catch {
            // Signed out.
          }
        return (disk.http as { request(r: unknown): Promise<unknown> }).request(req);
      },
    },
    corsProxy: `${GH.RELAY}/git`,
    onAuth: () => GH.gitAuth(ghEnv),
    onAuthFailure: () => ({ cancel: true }),
  });
  const deps: ops.GitDeps = {
    git: disk.git, fs: disk.fs, net, approve: ctx.approve, isStorage,
    author: () => GH.commitAuthor(ghEnv).catch(() => ({ name: "Beep", email: "beep@users.noreply.github.com" })),
  };
  /** The repo a command means: `-C dir`, else the folder under /repos the shell is in. */
  const repoAt = (path: string) => /^\/repos\/([^/]+)/.exec(followLinks(path, links))?.[1] ?? null;
  const gitEnv = async (cwd: string, stdin: string) => {
    const name = repoAt(cwd);
    const dir = name && (await ops.exists(disk.fs, `/repos/${name}/.git`)) ? `/repos/${name}` : null;
    return {
      git: disk.git, fs: disk.fs, dir, name, cwd: followLinks(cwd, links), author: deps.author, net, stdin, help: HELP.git,
      written: () => (dir ? [...written].filter((p) => p.startsWith(dir + "/")).map((p) => p.slice(dir.length + 1)) : []),
      noteWritten: (p: string) => void written.add(p),
      agentBranchName: ops.agentBranchName,
      call: async (tool: string, args: Record<string, unknown>, extra?: { pushBranch?: string }) =>
        tool === "git_clone" ? ops.clone(deps, String(args.repo), args.branch as string | undefined) : tool === "git_pull" ? ops.pull(deps, String(args.repo)) : ops.push(deps, String(args.repo), extra?.pushBranch),
      initDir: (arg?: string) => {
        const m = /^\/repos\/([^/]+)$/.exec(resolve(cwd, arg || "."));
        return m ? { dir: `/repos/${m[1]}`, path: `/repos/${m[1]}` } : null;
      },
      // `git clone URL DEST`: clones live in /repos/<name>; a DEST elsewhere becomes a link to it, as if cloned there.
      linkClone: (dest: string, repoPath: string) => {
        const p = resolve(cwd, dest);
        if (p === repoPath || /^\/(repos|home)(\/|$)/.test(p)) return p === repoPath ? p : null;
        links.set(p, repoPath);
        return p;
      },
    };
  };
  const git = cmd("git", async (argv, c) => {
    let args = [...argv];
    let cwd = c.cwd;
    while (args[0] === "-C" && args.length > 1) {
      cwd = resolve(cwd, args[1]!);
      args = args.slice(2);
    }
    return runGit(args, await gitEnv(cwd, utf8(c.stdin)));
  });
  const gh = cmd("gh", async (argv, c) => {
    if (!GH.signedIn(ghEnv) && !["help", "--help", "version", "--version"].includes(argv[0] ?? "help")) return fail("gh: sign in to GitHub in Settings first.");
    const genv = await gitEnv(c.cwd, utf8(c.stdin));
    let repo = null;
    let branch = null;
    if (genv.dir) {
      const o = (await disk.git.listRemotes({ fs: disk.fs, dir: genv.dir }).catch(() => [])).find((r) => r.remote === "origin");
      const m = o?.url.match(/github\.com\/([^/]+)\/([^/]+?)(\.git)?$/);
      if (m) repo = { owner: m[1]!, name: m[2]! };
      branch = (await disk.git.currentBranch({ fs: disk.fs, dir: genv.dir, fullname: false }).catch(() => null)) ?? null;
    }
    return runGh(argv, {
      gh: (path, o = {}) => GH.gh(ghEnv, path.replace(/^https:\/\/api\.github\.com/, ""), o.method, o.body, o),
      repo, branch, login: () => GH.login(ghEnv), repos: () => GH.accessibleRepos(ghEnv),
      approve: ctx.approve ? async (req) => ((await ctx.approve!({ label: `${req.title}?`, detail: (req.details ?? []).join("\n"), ...(req.grant ? { grant: req.grant } : { fresh: true }) })) ? "once" : "deny") : undefined,
      call: (tool, args) => genv.call(tool, args),
      stdin: genv.stdin, help: HELP.gh,
      exec: c.exec ? (line, o = {}) => c.exec!(line, { cwd: c.cwd, ...o }) : null,
      git: genv.dir ? (args) => runGit(args, genv) : null,
      readFile: async (p) => c.fs.readFile(c.fs.resolvePath(c.cwd, p)).catch(() => null),
      isStorage, storageName: chats?.name ?? null,
    });
  });

  const curl = cmd("curl", async (argv) => {
    const f = flags(argv, ["o", "H", "X", "d", "A", "m"]);
    const raw = f._.find((a) => /^(https?:\/\/|[\w-]+\.[\w.-]+)/i.test(a));
    if (!raw) return fail("curl: give a URL");
    if (f.X || f.d) return fail("curl here only reads pages (GET)");
    const url = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
    let res: Response;
    try {
      res = await doFetch(url, { redirect: "follow" });
    } catch {
      return fail(`curl: ${new URL(url).host} doesn't allow requests from a browser page. Use the web_fetch tool for it.`);
    }
    const body = await res.text();
    if (res.status >= 400) return fail(`curl: ${url} returned HTTP ${res.status}`);
    const html = /html/i.test(res.headers.get("content-type") ?? "") || /^\s*<(!doctype|html)/i.test(body);
    return say(html ? pageText(body) : body);
  });

  const wiki = cmd("wiki", async (argv) => {
    const query = argv.join(" ").trim();
    if (!query) return fail("usage: wiki <name or question>");
    const p = new URLSearchParams({
      action: "query", format: "json", formatversion: "2", origin: "*", redirects: "1", generator: "search", gsrsearch: query,
      gsrlimit: "3", gsrnamespace: "0", prop: "extracts|info", inprop: "url", exintro: "1", explaintext: "1", exlimit: "3",
    });
    try {
      const data = await (await doFetch(`https://en.wikipedia.org/w/api.php?${p}`)).json();
      const pages = ((data?.query?.pages ?? []) as { title: string; extract?: string; fullurl: string; index: number }[]).sort((a, b) => a.index - b.index);
      if (!pages.length) return fail(`wiki: nothing on Wikipedia for “${query}”`);
      return say(pages.map((pg) => `${pg.title} (${pg.fullurl})\n${(pg.extract ?? "").trim()}`).join("\n\n"));
    } catch (e) {
      return fail(`wiki: ${(e as Error).message}`);
    }
  });

  const node = cmd("node", async (argv, c) => {
    const f = flags(argv, ["e", "eval", "p", "print"]);
    let code = (f.e || f.eval || (f.p || f.print ? `console.log(${f.p || f.print})` : "")) as string;
    let file: string | null = null;
    if (!code && f._[0]) {
      file = c.fs.resolvePath(c.cwd, f._[0]);
      try { code = await c.fs.readFile(file); } catch { return fail(`node: cannot read ${f._[0]}`); }
    }
    if (!code && c.stdin) code = c.stdin;
    if (!code) return fail('usage: node -e "<code>" | node <file.js>');
    if (!usesModules(code) && !/\b(process|Buffer)\b/.test(code)) return runJs({ code });

    // Imports, require or Node's globals: link it (esm.ts) and run it as a module.
    const texts = [code];
    const imported: Record<string, string> = {};
    const read = async (p: string) => {
      const t = await c.fs.readFile(p).catch(() => null);
      if (t !== null) {
        texts.push(t);
        imported[p] = t;
      }
      return t;
    };
    const urls: string[] = [];
    const where = file ? file.slice(0, file.lastIndexOf("/")) || "/" : c.cwd;
    const fs = c.fs as unknown as FsLike;
    try {
      const { deps } = await findDeps(where, (p) => c.fs.readFile(p).catch(() => null));
      const loader: Loader = {
        read, deps: { ...deps }, builtins: {},
        latest: (name) => servedVersion(doFetch, name).then((r) => r.version, () => null),
        url: (s) => {
          const u = URL.createObjectURL(new Blob([s], { type: "text/javascript" }));
          urls.push(u);
          return u;
        },
      };
      // node:fs is ours (nodefs.ts), and it fills in esm.sh's fs too, so packages that use fs get the shell's files.
      const fsUrl = loader.url(fsShim(`${ESM}/node/fs.mjs`));
      const shims = { fs: fsUrl, "fs/promises": loader.url(fsPromisesShim(fsUrl, `${ESM}/node/fs/promises.mjs`)) };
      for (const [spec, which] of Object.entries(FS_SPECS)) loader.builtins![spec] = shims[which];
      const main = await link(code, file ?? `${where === "/" ? "" : where}/[eval].mjs`, loader);
      const notes = [...(loader.unpinned ?? [])].map(([name, v]) =>
        `node: ${name} isn't in package.json, so this loaded ${v ? `its latest version, ${name}@${v}` : "its latest version (esm.sh didn't say which)"}; npm install ${name} pins it`);
      const args = file ? [file, ...f._.slice(1)] : f._;
      const snap = await snapshot(fs, c.cwd, [c.cwd, where, "/tmp"], imported);
      const pre = `await import(${JSON.stringify(fsUrl)});\n${globalsFor(texts.join("\n"), args, c.cwd)}`;
      // Packages load over the network the first time, so modules get longer than plain code.
      const r = await runJs({ pre, main, snap }, 30_000, (op, a) => fsCall(fs, c.cwd, op, a));
      return notes.length ? { ...r, stderr: notes.join("\n") + "\n" + r.stderr } : r;
    } catch (e) {
      return fail(`node: ${(e as Error).message}`);
    } finally {
      urls.forEach((u) => URL.revokeObjectURL(u));
    }
  });

  // npm: nothing is downloaded. install/uninstall only edit the nearest package.json; node loads from esm.sh at that exact version.
  const npm = cmd("npm", async (argv, c) => {
    const [sub = "", ...rest] = argv;
    const f = flags(rest);
    const verb = ({ i: "install", install: "install", add: "install", uninstall: "uninstall", un: "uninstall", remove: "uninstall", rm: "uninstall", r: "uninstall", ls: "ls", list: "ls" } as Record<string, string>)[sub];
    if (!verb) return fail(sub ? `npm ${sub}: not here. ${HELP.npm!.trim()}` : HELP.npm!.trim());
    const found = await findDeps(c.cwd, (p) => c.fs.readFile(p).catch(() => null));
    let pkg: Record<string, unknown> = {};
    if (found.path) {
      try { pkg = JSON.parse(await c.fs.readFile(found.path)); } catch { return fail(`npm: ${found.path} isn't valid JSON`); }
    }
    const listed = () =>
      Object.entries(found.deps).map(([n, r]) => `${n}@${r}`).join("\n") || "(no dependencies)";
    if (verb === "ls") return say(`${found.path ?? "no package.json"}\n${listed()}`);
    const names = f._;
    if (verb === "install" && !names.length)
      return say(`Nothing to download: node loads packages from esm.sh at the versions in ${found.path ?? "package.json"}.\n${listed()}`);
    if (!names.length) return fail("usage: npm uninstall <name> …");

    const path = found.path ?? c.fs.resolvePath(c.cwd, "package.json");
    if (!found.path) pkg = { name: c.cwd.split("/").pop() || "app", private: true, type: "module" };
    const field = f.D || f["save-dev"] ? "devDependencies" : "dependencies";
    const lines: string[] = [];
    for (const spec of names) {
      const [name, range] = splitSpec(spec);
      if (verb === "uninstall") {
        let had = false;
        for (const k of ["dependencies", "devDependencies"]) {
          const d = pkg[k] as Record<string, string> | undefined;
          if (d && name in d) { delete d[name]; had = true; }
        }
        lines.push(had ? `removed ${name}` : `${name} wasn't in ${path}`);
        continue;
      }
      if (/^(file|link|workspace|git|https?):/.test(range)) return fail(`npm: ${spec}: only registry packages (esm.sh) work here`);
      let served: { status: number; version: string | null };
      try {
        served = await servedVersion(doFetch, name, range);
      } catch {
        return fail(`npm: couldn't reach esm.sh for ${spec}`);
      }
      if (served.status >= 400) return fail(`npm: ${spec} isn't on npm (esm.sh said HTTP ${served.status})`);
      if (!served.version) return fail(`npm: esm.sh didn't say which version of ${spec} it serves, so there's nothing exact to pin`);
      const save = served.version;
      for (const k of ["dependencies", "devDependencies"]) if (k !== field) delete (pkg[k] as Record<string, string> | undefined)?.[name];
      const into = ((pkg[field] as Record<string, string> | undefined) ?? {});
      into[name] = save;
      pkg[field] = Object.fromEntries(Object.entries(into).sort(([a], [b]) => a.localeCompare(b)));
      lines.push(`added ${name}@${save}${range && range !== save ? ` (what ${range} gives today)` : ""}`);
    }
    for (const k of ["dependencies", "devDependencies"]) if (pkg[k] && !Object.keys(pkg[k] as object).length) delete pkg[k];
    await c.fs.writeFile(path, JSON.stringify(pkg, null, 2) + "\n");
    return say(`${lines.join("\n")}\nwrote ${path} (nothing downloaded; node loads these from esm.sh)`);
  });

  // bc: decimals and percentages (bash's own $((…)) is integers only: 5*5/129 → 0).
  const bc = cmd("bc", async (argv, c) => {
    const exprs = String(c.stdin || argv.filter((a) => !a.startsWith("-")).join(" ")).split(/[\n;]+/).map((s) => s.trim()).filter(Boolean);
    if (!exprs.length) return fail('usage: echo "2.5 * 4" | bc -l');
    const out: string[] = [];
    for (const e of exprs) {
      const r = calculate(e);
      if (r.error) return fail(`bc: ${r.error}`);
      out.push(String(r.result));
    }
    return say(out.join("\n"));
  });

  const man = defineCommand("man", async (argv: string[]) => {
    const page = argv.filter((a) => !a.startsWith("-"))[0];
    if (page && !HELP[page]) return { stdout: "", stderr: `No manual entry for ${page}. Ordinary commands: try ${page} --help. Custom ones: man (no argument).\n`, exitCode: 16 };
    return say(HELP[page ?? "all"].trim());
  });

  return [git, gh, curl, wiki, node, npm, bc, man];
}

/** A page's readable text: no scripts, styles or hidden parts. Browser only (DOMParser). */
function pageText(html: string): string {
  if (typeof DOMParser === "undefined") return html;
  const doc = new DOMParser().parseFromString(html, "text/html");
  doc.querySelectorAll("script,style,noscript,svg,iframe,template,[hidden],[aria-hidden='true']").forEach((n) => n.remove());
  const title = doc.title.trim();
  const text = (doc.body?.innerText || doc.body?.textContent || "").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  return title ? `${title}\n\n${text}` : text;
}

/**
 * Runs JavaScript in a throwaway Worker (runner.ts). Plain code is eval'd (the last expression's value is printed); a
 * linked module (esm.ts) is imported after its setup code, so its imports still load from esm.sh. It has the Worker's
 * fetch, and its fs calls come back here (onFs).
 */
function runJs(job: Job, ms = 10_000, onFs?: OnFs): Promise<Result> {
  if (typeof Worker === "undefined") return Promise.resolve(fail("node: no JavaScript Worker here"));
  const url = URL.createObjectURL(new Blob([WORKER_SRC], { type: "text/javascript" }));
  const worker = new Worker(url);
  return drive(worker as never, job, ms, onFs).finally(() => URL.revokeObjectURL(url));
}
