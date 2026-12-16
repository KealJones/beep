// The model's tools, after Squiggle's (github.com/KealJones/squiggle, app/src/tools/bash.js): one `bash` tool on
// just-bash (a bash interpreter in TypeScript), with custom commands for what a shell in a browser can't do on its
// own. Plus core's lookups (search_history, recall, read_registers, resolve_reference: the ones the packet uses),
// search_files (core's file search over /home and /repos), remember (core's interest notes) and web search and fetch:
// Anthropic's own on Claude, and on other providers our own (webSearch, webFetch), through Squiggle's relay.
//
// Files (workspace.ts): /home and /repos (git clones) are kept in this browser (IndexedDB) between chats; /tmp and
// the rest live for the page. git and gh are Squiggle's (gitcli.js, ghcli.js) on isomorphic-git and Beep's GitHub sign-in.

import { type Note, addHook, canHook, commandDir, FileIndexCache, firingHooks, hookCommand, jobStarted, jobStatus, PACKAGE_TOOL, packageInfo, projectOf, recall, REMEMBER_TOOL, rememberResult, rangeOf, readTurns, runLookup, searchBudget, searchFiles, searchHistory, type FileIndex, type FileSearchInput, type Embed, type Hook, type JobDesk, type Profile, type Session, type TurnLookups } from "@beep/core";
import { calculate } from "./calc.ts";
import { SNAP_LIMITS } from "./nodefs.ts";
import { drive, WORKER_SRC, type Job, type OnFs } from "./runner.ts";
import * as T from "./toolchain/commands.ts";
import * as GH from "./github.ts";
import { runGit } from "./gitcli.js";
import { PREVIEW_MARK, previewPage } from "./preview.ts";
import { DOWNLOAD_MARK, zip } from "./download.ts";
import { runGh } from "./ghcli.js";
import * as ops from "./gitops.ts";
import { CONFIG_HELP, runConfig, type ApproveSetting, type Settings } from "./settings.ts";
import { followLinks, normalize, openDisk, resolve, WorkspaceFs, written, type Disk } from "./workspace.ts";

/** Where /home used to be kept (a path → text map in localStorage). Read once to move the files to the disk, then removed. */
export const FILES_KEY = "beep:files";

// The tool definitions live in core, so the evals offer the same ones.
export { BASH_DESCRIPTION, toolDefs } from "@beep/core";

/**
 * web_search and web_fetch for providers without Anthropic's server tools: they run here, like Squiggle's
 * (app/src/tools/web.js), with search through its relay's /search (DuckDuckGo, or a search API when it has a key).
 */
export const WEB_TOOLS = [
  {
    name: "web_search",
    description: "Search the web. Returns titles, links and snippets, and a short summary when there is one. To read a result, pass its url to web_fetch.",
    input_schema: { type: "object" as const, properties: { query: { type: "string", description: "What to search for" } }, required: ["query"] },
  },
  {
    name: "web_fetch",
    description: "Read a web page by its full URL, as readable text. Not a search engine: use web_search to find pages.",
    input_schema: { type: "object" as const, properties: { url: { type: "string", description: "A complete http(s) URL" } }, required: ["url"] },
  },
];

/** The tool definitions for a provider: Anthropic runs its server tools (the ones with a `type`); elsewhere they're swapped for WEB_TOOLS. */
export const providerDefs = <D extends { name: string }>(defs: D[], serverTools: boolean): (D | (typeof WEB_TOOLS)[number])[] =>
  serverTools ? defs : defs.flatMap((d): (D | (typeof WEB_TOOLS)[number])[] => ("type" in d ? WEB_TOOLS.filter((w) => w.name === d.name) : [d]));

/** How long a background job may run; a command in the turn gets a minute. */
export const JOB_LIMIT_MS = 30 * 60_000;

export const HELP: Record<string, string> = {
  all: `Custom commands here (each has --help):
  git      real git on /repos/<name>: clone, status, add, commit, diff, log, show, branch, switch, merge, push, pull, …
  gh       GitHub's CLI: pr list/view/create/merge/…, issue …, repo …, run …, release …, api
  curl     curl URL: a web page as readable text (pipe it: curl URL | grep -i word)
  wiki     wiki NAME: what Wikipedia says about something
  search_history  the tool as a command, for more than one search shows: search_history --from DATE > /tmp/h.md
  node     node -e CODE | node file.js|file.ts | node --test [files]: JavaScript/TypeScript with the shell's files
  npm      npm test, npm run <script>, npm ci/install (pins versions, nothing downloads), npm ls
  tsc      the project's TypeScript compiler: tsc -p . / tsc --noEmit / tsc -b, types from the CDN, no node_modules
  esbuild  esbuild's own CLI (esbuild-wasm, same version as the lockfile's esbuild)
  npx      npx <pkg> [args]: a package's bin (prettier, eslint, …) at the lockfile's version, else latest
  bc       echo "5*5/129" | bc -l: maths with decimals and %
  preview  preview [folder or .html file]: shows the user that page, live, under your reply (no build or server)
  download download FILE|FOLDER: a download button under your reply (a folder comes as a .zip, without .git and node_modules)
  beep     beep config ls|get|set|reset|device: this app's settings, when the user asks to change one (man beep-config)
Everything else is ordinary bash: cat, ls, grep, sed, awk, find, head, tail, wc, sort, jq, pipes, loops.
For anything these don't cover, push a branch and read CI with gh run list / gh run view
(there is no gh run watch).
Files: /home (kept between chats), /repos/<name> (git clones, kept too), /tmp (this session only).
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
  In the terminal chat, local, private and cloud-metadata addresses are refused unless the user allows that one call.
  curl https://example.com | grep -i -m5 word     find a line without reading the whole page`,
  wiki: `wiki NAME: the opening of the best-matching Wikipedia articles, with their links.   wiki "Emma Stone"`,
  search_history: `search_history: the search_history tool as a command, the same code, so its output can go to a file or a pipe.
  search_history WORDS [-n N]                         search past chats (N passages; the tool's count by default)
  search_history --around ID [--before N] [--after N] the turns around one, word for word
  search_history --from X [--to Y]                    the turns from X to Y. X and Y are a turn ID or a date and time
                                                      (2026/12/01 14:30, 2026-12-01, ISO); "" or no --to is the latest,
                                                      --from "" the very first
  Printed straight back, a read is cut to search_history's size. Into a pipe or a file it's the whole range:
  search_history --from "" > /tmp/all.md && wc -l /tmp/all.md && grep -n -i fruit /tmp/all.md`,
  node: `node -e "CODE" | node file.js|file.ts [args] | echo CODE | node | node --test [files or globs]: run JavaScript
  in a Worker in this page and print its console output (and, for plain code, the last expression's value). Like
  Node, it waits for timers, callbacks and requests to finish, up to 2 minutes. TypeScript files run with their types
  stripped, like Node 22.18+ (--experimental-strip-types and other Node flags are accepted).
  node --test: Node's test runner. Each file runs in its own Worker with node:test (test/it/describe, hooks,
  subtests, skip/todo/only, mock.fn/mock.method, --test-name-pattern) and node:assert; output and the ℹ totals look
  like Node's spec reporter, exit 1 when a test fails. With no files it finds Node's default test file names.
  What it can do:
  - Files: node:fs reads and writes any of the shell's files (/home, /repos, /tmp), like any other command.
    fs/promises and callbacks work on every file, live. Sync calls (readFileSync, writeFileSync, appendFileSync,
    existsSync, statSync, readdirSync, mkdirSync, rmSync, renameSync, copyFileSync, cpSync, …) work on a copy taken
    when node starts: the folder node ran in, the script's folder, /tmp and every file it imports (up to
    ${SNAP_LIMITS.entries} files, ${SNAP_LIMITS.bytes >> 20} MB). Their changes are saved to the shell's files before node returns.
    A sync read outside that copy says so; use fs.promises there. No file descriptors or streams (openSync,
    createReadStream).
  - Network: fetch works (for sites that allow requests from a browser page).
  - Packages: import or require them; they load from esm.sh at the version package-lock.json has (the copy Node
    would find from that file), else the exact version in the nearest package.json (npm install pins one). A
    package in neither loads its latest version, and node says which one it got. Workspace packages (npm
    workspaces) load from their own files. ./relative files come from the shell's files; Node's own modules (path,
    events, util, crypto, …) are esm.sh's browser versions, with createHash/createHmac and util.parseArgs filled
    in; process.argv, process.env and Buffer are there.
  What it can't do: native addons, child processes (child_process), servers that listen, a real node_modules,
  mock.timers, symlinks, or file descriptors. Packages run their browser builds from esm.sh, so code that only works
  on Node's own build of a package can differ. For anything that needs real Node, push a branch and watch CI
  (gh run list, gh run view).`,
  npm: `npm test | npm run <script> [-- args] | npm start | npm run (lists scripts) | -w <workspace> | -ws
  npm ci | npm install (no names) | npm install <pkg>[@range] … [-D] | npm uninstall <pkg> … | npm ls
  Nothing is downloaded and there's no node_modules. ci/install read package-lock.json (or resolve package.json's
  ranges once) and print the exact versions every tool here then uses: code loads from esm.sh at those versions,
  files from cdn.jsdelivr.net. npm install <pkg> pins the exact version in package.json.
  Scripts run through this shell (pre/post scripts too), so they work when their commands do: node, node --test,
  npm, npx, tsc, esbuild, git, and the ordinary shell commands.`,
  tsc: `tsc [args]: the real TypeScript compiler's command line (-p ., --noEmit, -b, --checkJs, a list of files, …) at
  the version package-lock.json pins, from esm.sh. lib.*.d.ts, packages' own .d.ts and @types/* are read from
  jsDelivr at the lockfile's versions only when tsc asks for them; workspace packages resolve to their own folders.
  Output and exit codes are tsc's. The first run in a project fetches each file as tsc reads it (tens of seconds for
  a big project); later runs fetch the same files side by side and take a few seconds. With no typescript in the
  project: npx -p typescript@5.9.3 tsc … (or npx tsc: latest, and it says so).`,
  esbuild: `esbuild [args]: esbuild's own command line (entry points, --bundle, --outfile/--outdir, --format, --minify,
  --platform, tsconfig, …) from esbuild-wasm at the lockfile's esbuild version (latest if there's none, and it
  says so). It reads the shell's files and node_modules from jsDelivr, and writes its output to the shell's files.
  esbuild's JavaScript API inside a node script (import { build } from "esbuild") isn't covered yet.`,
  npx: `npx [-y] [-p pkg@version] <command>[@version] [args]: runs a package's bin like npm's npx, with nothing installed.
  Which version: -p's or command@version if given, else the lockfile's, else npm's latest (npx says so).
  tsc and esbuild go to the commands above. Native packages run their WebAssembly build of the same version:
  esbuild → esbuild-wasm, rollup (and @rollup/rollup-<platform>) → @rollup/wasm-node.
  Any other bin (prettier, eslint, …) runs in node from the package's own published files on jsDelivr, with its
  dependencies at the lockfile's versions; it reads and writes the shell's files and loads config files.
  It can't run what needs a child process, a native addon, or a server that listens.`,
  download: `download FILE|FOLDER   (under /home or /repos): puts a download button under your reply. A folder comes as a .zip of
  everything in it but .git and node_modules, made when the user clicks, so it has the files as they are then. No need to zip it yourself.`,
  preview: `preview [FOLDER or FILE.html]   (default: the folder you're in): shows the user that page, live, in a card under your reply.
  Styles, scripts and pictures from the same files are put in for it, and links between its pages work. Nothing to build
  or serve, and no screenshot needed: it shows the files as they are when the user looks.`,
  bc: `echo "EXPR" | bc -l   (or bc "EXPR"): maths with decimals; also 15% of 240, $1,200 * 3, sqrt(2).
  bash's own $((…)) is whole numbers only.`,
  beep: CONFIG_HELP,
  "beep-config": CONFIG_HELP,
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
  /** The notes already saved, so remember doesn't save one twice. */
  notes?: readonly Note[];
  /** Asks the user before a push to a branch that isn't agent/, a PR merge or a GitHub API write. Absent: those are refused. */
  approve?: (ask: ops.Ask) => Promise<boolean>;
  /** This turn's search_history (core's messagePrompt), so a prefetched call and the model's own agree word for word. */
  search?: (query: string, limit?: number) => string;
  /** This turn's search_history range read (core's messagePrompt). */
  read?: TurnLookups["read"];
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
  /** Strips TypeScript types for node (esbuild-wasm in the page when left out; tests pass Node's own). */
  transform?: (code: string, path: string) => Promise<string>;
  /** The app's settings, for `beep config`. */
  settings?: Settings;
  /** Asks the user before a settings change that loosens permissions or raises the spending cap. Absent: those are refused. */
  approveSetting?: ApproveSetting;
  /** Stops the command (the stop button): just-bash at its next statement. */
  signal?: AbortSignal;
  /** A site the user's settings block: our own web_search leaves its results out. */
  webBlocked?: (url: string) => boolean;
}

/** One index cache per disk, so a turn only rereads the files that changed since the last one. */
const fileCaches = new WeakMap<Disk, FileIndexCache>();

/** Lines that run the toolchain get longer than the shell's usual minute. */
const LONG_RUN = /(^|[\s;&|(])(npm|npx|node|tsc|vitest|esbuild|vite)(\s|$)/;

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

/**
 * What package_info reads and calls: lockfiles from the shell's disk and the registry through the tools' fetch. The
 * packet's call (chat.ts) and the model's own (runTool) both take it from here, so they read the same files.
 */
export async function packageSources(disk?: Disk, doFetch?: typeof fetch): Promise<{ fs?: Disk["fs"]["promises"]; fetch: typeof fetch }> {
  const d = disk ?? (typeof indexedDB === "undefined" ? undefined : await openDisk().catch(() => undefined));
  return { fs: d?.fs.promises, fetch: doFetch ?? fetch };
}

/** "checked npm for “vite, react”", for the chat. */
export const packagesLabel = (names: unknown) => `checked npm for “${(Array.isArray(names) ? names : [names]).map(String).join(", ").slice(0, 60)}”`;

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
  /** A shell command's exit code, when it wasn't 0. */
  exitCode?: number;
}

export async function runTool(name: string, input: Record<string, unknown>, ctx: ToolContext): Promise<ToolRun> {
  if (name === "search_history") {
    // core's dispatch: a query searches, a turn ID reads the chat word for word around it or from it.
    const search = ctx.search ?? ((query: string) => searchHistory(ctx.history, query, ctx.profile, ctx.embed));
    const read = ctx.read ?? ((range, budget = searchBudget(ctx.profile)) => readTurns(ctx.history, range, budget));
    const range = rangeOf(input);
    return { output: runLookup(name, input, { search, read })!, isError: false, label: range ? `read past chats ${range.around ? `around ${range.around}` : `from ${range.from || "the start"}${range.to ? ` to ${range.to}` : ""}`}` : `searched past chats for “${String(input.query ?? "")}”` };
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
  if (name === PACKAGE_TOOL.name) {
    // core's packageInfo, the function the packet's call ran, over the files as they are now.
    const output = await packageInfo(input.names, { ...(await packageSources(ctx.disk, ctx.fetch)), project: projectOf(await fileIndex(ctx.disk, ctx.store)), cutoff: ctx.profile.knowledgeCutoff });
    return { output, isError: false, label: packagesLabel(input.names) };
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
  if (name === "web_search") return webSearch(String(input.query ?? "").trim(), ctx);
  if (name === "web_fetch") return webFetch(String(input.url ?? "").trim(), ctx);
  if (name === "bash" && input.background === true) return background(String(input.command ?? "").trim(), ctx);
  if (name === "bash") return bash(String(input.command ?? "").trim(), ctx);
  // The call is the note: once the turn is saved, remembered.ts reads it back from the turn's tool record.
  if (name === REMEMBER_TOOL.name) return { ...rememberResult(input, ctx.notes), label: `remembered “${input.topic ?? ""}: ${input.value ?? ""}”` };
  return { output: `No tool named ${name}.`, isError: true, label: name };
}

/** web_search on a provider without Anthropic's: the relay's results as a numbered list, without sites the user blocked. */
async function webSearch(query: string, ctx: ToolContext): Promise<ToolRun> {
  const label = `searched the web for “${query}”`;
  if (!query) return { output: "Give a search query.", isError: true, label };
  let d: { results?: { title: string; url: string; snippet?: string }[]; answer?: { heading?: string; text: string; source?: string; url?: string } | null; error?: string };
  try {
    const res = await (ctx.fetch ?? fetch)(`${GH.RELAY}/search?q=${encodeURIComponent(query)}&n=8`, { cache: "no-store", signal: ctx.signal });
    d = await res.json().catch(() => ({ error: `Search failed (HTTP ${res.status}).` }));
    if (!res.ok) d.error ??= `Search failed (HTTP ${res.status}).`;
  } catch (e) {
    if (ctx.signal?.aborted) throw e;
    return { output: "Couldn't reach the search relay.", isError: true, label };
  }
  if (d.error) return { output: d.error, isError: true, label };
  const results = (d.results ?? []).filter((r) => !ctx.webBlocked?.(r.url));
  const a = d.answer;
  const summary = a ? `Summary${a.heading ? ` of "${a.heading}"` : ""} (${[a.source, a.url].filter(Boolean).join(", ")}):\n${a.text}\n\n` : "";
  const list = results.map((r, i) => `${i + 1}. ${r.title}\n   ${r.url}${r.snippet ? `\n   ${r.snippet}` : ""}`).join("\n");
  return { output: (summary + list).trim() || "No results.", isError: false, label: `${label} (${results.length})` };
}

/** web_fetch on a provider without Anthropic's: the page straight from here, or through the relay when the site refuses a browser page. */
async function webFetch(raw: string, ctx: ToolContext): Promise<ToolRun> {
  const url = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
  const label = `read ${url}`;
  const doFetch = ctx.fetch ?? fetch;
  let res: Response;
  let status: number;
  try {
    res = await doFetch(url, { redirect: "follow", signal: ctx.signal });
    status = res.status;
  } catch (e) {
    if (ctx.signal?.aborted) throw e;
    // The terminal chat's fetch refuses local and private addresses with its own reason; the relay mustn't get those either.
    if ((e as { code?: string })?.code === "LOCAL_ADDRESS") return { output: (e as Error).message, isError: true, label };
    try {
      res = await doFetch(`${GH.RELAY}/fetch?url=${encodeURIComponent(url)}`, { signal: ctx.signal });
      status = Number(res.headers.get("x-upstream-status")) || res.status;
    } catch (e2) {
      if (ctx.signal?.aborted) throw e2;
      return { output: `Couldn't read ${url}: the site refuses requests from a browser page and the relay couldn't be reached.`, isError: true, label };
    }
  }
  const body = await res.text();
  if (status >= 400) return { output: `${url} returned HTTP ${status}${status === 404 ? " (no such page)" : ""}.`, isError: true, label: `couldn't read ${url} (HTTP ${status})` };
  const html = /html/i.test(res.headers.get("content-type") ?? "") || /^\s*<(!doctype|html)/i.test(body);
  return { output: `${url}\n\n${html ? pageText(body) : body}`, isError: false, label };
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

/** Puts these files (paths relative to the repo) in /repos/<name> as a new local git repo with one commit, in place of what's there. */
export async function seedRepo(name: string, files: Record<string, string>, message: string, author: ops.Author, disk?: Disk) {
  disk ??= await openDisk();
  const dir = `${ops.REPOS}/${name}`;
  await ops.rmrf(disk.fs, dir);
  for (const [rel, text] of Object.entries(files)) {
    const path = normalize(`${dir}/${rel}`);
    if (!path.startsWith(`${dir}/`) || path.split("/").includes(".git")) continue;
    await ops.mkdirp(disk.fs, path.slice(0, path.lastIndexOf("/")));
    await disk.fs.promises.writeFile(path, text, "utf8");
  }
  await disk.git.init({ fs: disk.fs, dir, defaultBranch: "main" });
  await disk.git.add({ fs: disk.fs, dir, filepath: "." });
  await disk.git.commit({ fs: disk.fs, dir, message, author });
  await disk.fs.promises.flush?.();
  resetShell();
}

/** A page from the shell's files as one document for the preview card's frame (preview.ts). */
export async function previewHtml(file: string, root: string, disk?: Disk): Promise<string> {
  disk ??= await openDisk();
  const fsp = disk.fs.promises;
  const list = async (dir: string): Promise<string[]> =>
    (
      await Promise.all(
        (await fsp.readdir(dir)).filter((n) => n !== ".git" && n !== "node_modules").map(async (n) => ((await fsp.stat(`${dir}/${n}`)).isDirectory() ? list(`${dir}/${n}`) : [`${dir}/${n}`])),
      )
    ).flat();
  return previewPage(file, root, { text: (p) => fsp.readFile(p, "utf8") as Promise<string>, bytes: async (p) => new Uint8Array((await fsp.readFile(p)) as unknown as ArrayBuffer), list });
}

/** What the download button saves: the file as it is, or a folder as a .zip. */
export async function downloadBlob(path: string, disk?: Disk): Promise<{ name: string; blob: Blob }> {
  disk ??= await openDisk();
  const fsp = disk.fs.promises;
  const name = path.slice(path.lastIndexOf("/") + 1);
  const read = async (p: string) => new Uint8Array((await fsp.readFile(p)) as unknown as ArrayBuffer);
  if (!(await fsp.stat(path)).isDirectory()) return { name, blob: new Blob([await read(path)]) };
  const files: { path: string; bytes: Uint8Array }[] = [];
  const walk = async (dir: string): Promise<void> => {
    for (const n of (await fsp.readdir(dir)).sort()) {
      if (n === ".git" || n === "node_modules") continue;
      if ((await fsp.stat(`${dir}/${n}`)).isDirectory()) await walk(`${dir}/${n}`);
      else files.push({ path: `${dir}/${n}`.slice(path.length - name.length), bytes: await read(`${dir}/${n}`) });
    }
  };
  await walk(path);
  return { name: `${name}.zip`, blob: new Blob([zip(files)], { type: "application/zip" }) };
}

/** Deletes /home and every clone in /repos (Delete everything). */
export async function clearFiles(disk?: Disk) {
  disk ??= await openDisk();
  await ops.rmrf(disk.fs, "/home");
  await ops.rmrf(disk.fs, "/repos");
  await disk.fs.promises.flush?.();
  resetShell();
}

/** After a history read cut because it came straight back to the model. */
export const HISTORY_CUT = "(Cut to search_history's size because it came straight back here. Into a file or a pipe it's all there: search_history … > /tmp/h.md, then grep or wc it.)";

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
  return { output, isError: false, label: `${r.exitCode ? `${label} (exit ${r.exitCode})` : label}${ran}`, ...(r.exitCode ? { exitCode: r.exitCode } : {}) };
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
    // The job's own signal stops it, never the turn's (#21: stopping a reply doesn't cancel a job).
    const r = await shell(command, { ...ctx, approve, signal: undefined }, JOB_LIMIT_MS, signal);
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
  // What history printed past search_history's limit, to cut if it comes straight back rather than into a pipe or a file.
  const historyShown: { full: string; cut: string }[] = [];
  // A toolchain line on the shell's own commands (#39) gets 15 minutes; a background job (#21) keeps its own.
  const limit = LONG_RUN.test(command) ? Math.max(limitMs, 15 * 60_000) : limitMs;
  const customCommands = [...commands(L.defineCommand, ctx, disk, historyShown), hooks.command];
  const sh = new L.Bash({ fs, cwd: "/home", env: { HOME: "/home" }, customCommands, executionLimits: { maxExecutionTimeMs: limit } } as never);
  let r: { stdout: string; stderr: string; exitCode: number };
  try {
    r = await sh.exec(hooks.wrappers + command, { signal: signal ?? ctx.signal });
  } catch (e) {
    r = { stdout: "", stderr: String((e as Error)?.message ?? e), exitCode: 1 };
  }
  // LightningFS saves to IndexedDB after 500 ms idle; a reload inside that would lose the writes.
  await disk.fs.promises.flush?.().catch(() => {});
  for (const { full, cut } of historyShown) if (r.stdout.includes(full)) r.stdout = r.stdout.replace(full, () => `${cut}\n${HISTORY_CUT}`);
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

function commands(defineCommand: JustBash["defineCommand"], ctx: ToolContext, disk: Disk, historyShown: { full: string; cut: string }[] = []) {
  const doFetch = ctx.fetch ?? fetch;
  const cmd = (name: string, run: (argv: string[], c: Ctx) => Promise<Result>) =>
    defineCommand(name, async (argv: string[], c: unknown) =>
      // git commit -h and git log -h aren't asking for help, npx prettier --help asks prettier, and beep reads its own (a value may well contain "-h").
      (name === "npx" ? ["--help", "-h"].includes(argv[0]!) : argv.includes("--help") || argv.includes("-h")) && name !== "beep" && !(name === "git" && ["commit", "log"].includes(argv[0]!))
        ? say(HELP[name]!.trim())
        : run(argv, c as Ctx),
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
    } catch (e) {
      // The terminal chat's fetch refuses local and private addresses with its own reason.
      if ((e as { code?: string })?.code === "LOCAL_ADDRESS") return fail(`curl: ${(e as Error).message}`);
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

  // search_history in the shell, the same core code. What comes straight back to the model keeps the tool's
  // limit (shell() cuts it); what goes into a pipe or a file is the whole range.
  const history = cmd("search_history", async (argv) => {
    const words = argv.flatMap((a) => (/^--\w+=/.test(a) ? [a.slice(0, a.indexOf("=")), a.slice(a.indexOf("=") + 1)] : [a]));
    const f = flags(words, ["around", "before", "after", "from", "to", "n"]);
    const num = (v: unknown) => (typeof v === "string" && /^\d+$/.test(v) ? Number(v) : undefined);
    const query = f._.join(" ").trim();
    const input: Record<string, unknown> = { query, around: f.around, before: num(f.before), after: num(f.after), from: f.from, to: f.to };
    for (const k of ["around", "from", "to"]) if (input[k] === true) return fail(`search_history: --${k} needs a value (a turn ID${k === "around" ? "" : ", a date and time, or \"\" for the very start or end"})`);
    const range = rangeOf(input);
    const search = ctx.search ?? ((q: string, limit?: number) => searchHistory(ctx.history, q, limit ? { ...ctx.profile, searchResults: limit } : ctx.profile, ctx.embed));
    const read = ctx.read ?? ((r, budget = searchBudget(ctx.profile)) => readTurns(ctx.history, r, budget));
    if (range) {
      const full = read(range, Infinity);
      const cut = read(range);
      if (full !== cut) historyShown.push({ full, cut });
      return say(full);
    }
    if (query) return say(search(query, num(f.n)));
    return fail(HELP.search_history!);
  });

  // node and npm (toolchain/commands.ts): lockfile-pinned packages from the CDN, TypeScript stripped, node --test.
  const tenv: T.CmdEnv = { fetch: doFetch, runJs, transform: ctx.transform };
  const node = cmd("node", (argv, c) => T.node(argv, c, tenv));
  const npm = cmd("npm", (argv, c) => T.npm(argv, c, tenv, HELP.npm!));
  const tsc = cmd("tsc", (argv, c) => T.tsc(argv, c, tenv));
  const esbuild = cmd("esbuild", (argv, c) => T.esbuild(argv, c, tenv));
  const npx = cmd("npx", (argv, c) => T.npx(argv, c, tenv));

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

  // The web chat shows the page under the reply (main.ts previewCard); in the CLI and the evals it's only this line.
  const preview = cmd("preview", async (argv, c) => {
    const target = c.fs.resolvePath(c.cwd, argv.find((a) => !a.startsWith("-")) ?? ".");
    const isDir = await disk.fs.promises.stat(target).then((s) => s.isDirectory(), () => false);
    const file = isDir ? `${target.replace(/\/$/, "")}/index.html` : target;
    if (!/^\/(?:home|repos)\//.test(file) || !/\.html?$/i.test(file) || !(await ops.exists(disk.fs, file)))
      return fail(`preview: no page at ${file}. Give a folder with an index.html, or an .html file, under /home or /repos.`);
    return say(`${PREVIEW_MARK} ${file}\nIt shows the files as they are when the user looks: styles, scripts and pictures from the same folder, nothing to build or serve.`);
  });

  // The web chat puts a download button under the reply (main.ts downloadCard); elsewhere it's only this line.
  const download = cmd("download", async (argv, c) => {
    const arg = argv.find((a) => !a.startsWith("-"));
    if (!arg) return fail("usage: download FILE|FOLDER (under /home or /repos)");
    const target = c.fs.resolvePath(c.cwd, arg).replace(/\/$/, "");
    if (!/^\/(?:home|repos)\/./.test(target) || !(await ops.exists(disk.fs, target)))
      return fail(`download: nothing at ${target}. Offer a file or folder under /home or /repos (copy it out of /tmp first: /tmp isn't kept).`);
    return say(`${DOWNLOAD_MARK} ${target}\nThe user gets a button under your reply${(await disk.fs.promises.stat(target)).isDirectory() ? " that downloads the folder as a .zip (without .git and node_modules)" : ""}. Nothing more to do for it.`);
  });

  const man = defineCommand("man", async (argv: string[]) => {
    const page = argv.filter((a) => !a.startsWith("-"))[0];
    if (page && !HELP[page]) return { stdout: "", stderr: `No manual entry for ${page}. Ordinary commands: try ${page} --help. Custom ones: man (no argument).\n`, exitCode: 16 };
    return say(HELP[page ?? "all"].trim());
  });

  const beep = cmd("beep", async (argv) => {
    if (argv[0] !== "config") return argv[0] && !["help", "--help", "-h"].includes(argv[0]) ? fail("usage: beep config ls|get|set|reset|device (man beep-config)") : say(CONFIG_HELP);
    if (!ctx.settings) return fail("beep config: no settings here.");
    return runConfig(argv.slice(1), ctx.settings, ctx.approveSetting);
  });

  return [git, gh, curl, wiki, history, node, npm, npx, tsc, esbuild, bc, preview, download, man, beep];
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
