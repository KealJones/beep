// The model's tools, after Squiggle's (github.com/KealJones/squiggle, app/src/tools/bash.js): one `bash` tool on
// just-bash (a bash interpreter in TypeScript), with custom commands for what a shell in a browser can't do on its
// own. Plus search_history (core's search, the one the packet uses) and Anthropic's own web search and fetch.
//
// Files (workspace.ts): /home and /repos (git clones) are kept in this browser (IndexedDB) between chats; /tmp and
// the rest live for the page. git and gh are Squiggle's (gitcli.js, ghcli.js) on isomorphic-git and Beep's GitHub sign-in.

import { CODE_TOOL, findCode, languageOf, NO_CODE, SEARCH_TOOL, searchHistory, SymbolIndex, type Embed, type Profile, type Session } from "@beep/core";
import { calculate } from "./calc.ts";
import { ESM, findDeps, globalsFor, link, pickedVersion, splitSpec, usesModules, type Loader } from "./esm.ts";
import { FS_SPECS, fsCall, fsShim, type FsLike } from "./nodefs.ts";
import * as GH from "./github.ts";
import { runGit } from "./gitcli.js";
import { runGh } from "./ghcli.js";
import * as ops from "./gitops.ts";
import { followLinks, normalize, openDisk, resolve, WorkspaceFs, written, type Disk } from "./workspace.ts";

/** Where /home used to be kept (a path → text map in localStorage). Read once to move the files to the disk, then removed. */
export const FILES_KEY = "beep:files";

export const BASH_DESCRIPTION =
  "Run bash: pipes, cat, ls, grep, sed, awk, find, jq, the usual tools. Files: /home (kept in this browser), /repos (git clones), /tmp. " +
  "Custom commands: git, gh, curl, wiki, node, npm, bc (`man` lists them, `<command> --help` explains one).";

export const HELP: Record<string, string> = {
  all: `Custom commands here (each has --help):
  git      real git on /repos/<name>: clone, status, add, commit, diff, log, show, branch, switch, merge, push, pull, …
  gh       GitHub's CLI: pr list/view/create/merge/…, issue …, repo …, run …, release …, api
  curl     curl URL: a web page as readable text (pipe it: curl URL | grep -i word)
  wiki     wiki NAME: what Wikipedia says about something
  node     node -e CODE or node file.js: run JavaScript (imports load from esm.sh)
  npm      npm install <pkg>: write a dependency into package.json for node (nothing downloads)
  bc       echo "5*5/129" | bc -l: maths with decimals and %
Everything else is ordinary bash: cat, ls, grep, sed, awk, find, head, tail, wc, sort, jq, pipes, loops.
Files: /home (kept in this browser between chats), /repos/<name> (git clones, kept too), /tmp (this page only).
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
  node: `node -e "CODE" | node file.js [args] | echo CODE | node: run JavaScript in a sandbox; prints console.log output
  (and, for plain code, the value of the last expression). fetch is off; it can't reach the web.
  import/require work: packages load from esm.sh at the version in the nearest package.json (see npm), Node's own
  modules (path, events, util, …) are esm.sh's browser versions, and ./relative files come from the shell's files.
  node:fs works on the shell's files, async only (fs/promises or callbacks; readFileSync and friends throw). Writes
  stay under the folder node ran in and /tmp. process.argv and Buffer are there when used.`,
  npm: `npm install <pkg>[@range] … [-D]   npm uninstall <pkg> …   npm ls
  Nothing is downloaded: install checks the package is on esm.sh and writes its version into the nearest
  package.json (making one here if there's none); node then imports it from esm.sh at that version.`,
  bc: `echo "EXPR" | bc -l   (or bc "EXPR"): maths with decimals; also 15% of 240, $1,200 * 3, sqrt(2).
  bash's own $((…)) is whole numbers only.`,
};

/** Tool definitions for the Messages API. Haiku takes the older server-tool versions. */
export function toolDefs(model: string) {
  const basic = model.includes("haiku");
  return [
    {
      name: "bash",
      description: BASH_DESCRIPTION,
      input_schema: {
        type: "object",
        properties: { command: { type: "string", description: 'The command, e.g. ls /home or grep -rn "todo" /home | head' } },
        required: ["command"],
      },
    },
    SEARCH_TOOL,
    CODE_TOOL,
    { type: basic ? "web_search_20250305" : "web_search_20260209", name: "web_search", max_uses: 5 },
    { type: basic ? "web_fetch_20250910" : "web_fetch_20260209", name: "web_fetch", max_uses: 5 },
  ];
}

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
  search?: (query: string) => string;
  /** This turn's find_code, the same way. */
  code?: (query: string) => string;
}

/**
 * The symbol index over the code files in /home, read from the shell's disk; none when there's no code, or no disk
 * (Node without a test disk).
 */
export async function codeIndex(disk?: Disk, store?: ToolContext["store"]): Promise<SymbolIndex | undefined> {
  try {
    if (!disk && typeof indexedDB === "undefined") return undefined;
    const home = await homeFiles(disk, store);
    const files = Object.entries(home).filter(([path]) => languageOf(path)).map(([path, text]) => ({ path, text }));
    return files.length ? new SymbolIndex(files) : undefined;
  } catch {
    return undefined;
  }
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
  if (name === "find_code") {
    const query = String(input.query ?? "");
    const index = ctx.code ? undefined : await codeIndex(ctx.disk, ctx.store);
    const output = ctx.code ? ctx.code(query) : index ? findCode(index, query, ctx.profile).text || NO_CODE : NO_CODE;
    return { output, isError: false, label: `looked up code for “${query.replace(/\s+/g, " ").slice(0, 60)}”` };
  }
  if (name === "bash") return bash(String(input.command ?? "").trim(), ctx);
  return { output: `No tool named ${name}.`, isError: true, label: name };
}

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

/** Forget the page's /tmp and links (after Delete everything or an import). */
export function resetShell() {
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

async function bash(command: string, ctx: ToolContext): Promise<ToolRun> {
  const label = `$ ${command.replace(/\s+/g, " ").slice(0, 80)}`;
  if (!command) return { output: "The command was empty. Put the whole shell line in command, e.g. ls /home or man.", isError: true, label };
  let L: JustBash;
  try {
    L = await loadShell();
  } catch (e) {
    return { output: (e as Error).message, isError: true, label };
  }
  let disk: Disk;
  try {
    disk = ctx.disk ?? (await openDisk());
    await migrate(disk, ctx.store ?? globalThis.localStorage);
    await ops.mkdirp(disk.fs, "/home");
    await ops.mkdirp(disk.fs, "/repos");
  } catch (e) {
    return { output: `The shell's files couldn't open (this browser may block storage here): ${(e as Error)?.message ?? e}`, isError: true, label };
  }
  tmpFs ??= new L.InMemoryFs({ "/tmp/.keep": "" });
  const fs = new WorkspaceFs(disk, tmpFs, links);
  await fs.refreshIndex();
  const shell = new L.Bash({ fs, cwd: "/home", env: { HOME: "/home" }, customCommands: commands(L.defineCommand, ctx, disk), executionLimits: { maxExecutionTimeMs: 60_000 } } as never);
  let r: { stdout: string; stderr: string; exitCode: number };
  try {
    r = await shell.exec(command);
  } catch (e) {
    r = { stdout: "", stderr: String((e as Error)?.message ?? e), exitCode: 1 };
  }
  // LightningFS saves to IndexedDB after 500 ms idle; a reload inside that would lose the writes.
  await disk.fs.promises.flush?.().catch(() => {});
  // The whole output, like Squiggle: keeping it short (head, grep, > /tmp/x) is the model's job.
  const parts = [r.stdout, r.stderr && `stderr:\n${r.stderr}`, r.exitCode ? `exit code ${r.exitCode}` : ""].filter(Boolean);
  return { output: parts.join("\n") || "(no output)", isError: false, label: r.exitCode ? `${label} (exit ${r.exitCode})` : label };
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
    if (!usesModules(code) && !/\b(process|Buffer)\b/.test(code)) return runJs(code);

    // Imports, require or Node's globals: link it (esm.ts) and run it as a module.
    const texts = [code];
    const read = async (p: string) => {
      const t = await c.fs.readFile(p).catch(() => null);
      if (t !== null) texts.push(t);
      return t;
    };
    const urls: string[] = [];
    const where = file ? file.slice(0, file.lastIndexOf("/")) || "/" : c.cwd;
    try {
      const { deps } = await findDeps(where, (p) => c.fs.readFile(p).catch(() => null));
      const loader: Loader = {
        read, deps, builtins: {},
        url: (s) => {
          const u = URL.createObjectURL(new Blob([s], { type: "text/javascript" }));
          urls.push(u);
          return u;
        },
      };
      // node:fs is ours (nodefs.ts): async calls come back to the page and run on the shell's files.
      const shims = { fs: loader.url(fsShim("fs")), "fs/promises": loader.url(fsShim("fs/promises")) };
      for (const [spec, which] of Object.entries(FS_SPECS)) loader.builtins![spec] = shims[which];
      const main = await link(code, file ?? `${where === "/" ? "" : where}/[eval].mjs`, loader);
      const args = file ? [file, ...f._.slice(1)] : f._;
      const onFs = (op: string, a: unknown[]) => fsCall(c.fs as unknown as FsLike, c.cwd, op, a);
      // Packages load over the network the first time, so modules get longer than plain code.
      return await runJs({ pre: globalsFor(texts.join("\n"), args, c.cwd), main }, 30_000, onFs);
    } catch (e) {
      return fail(`node: ${(e as Error).message}`);
    } finally {
      urls.forEach((u) => URL.revokeObjectURL(u));
    }
  });

  // npm: nothing is downloaded. install/uninstall only edit the nearest package.json; node loads from esm.sh at that version.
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
      let res: Response;
      try {
        res = await doFetch(`${ESM}/${name}${range ? "@" + range : ""}`);
      } catch {
        return fail(`npm: couldn't reach esm.sh for ${spec}`);
      }
      if (!res.ok) return fail(`npm: ${spec} isn't on npm (esm.sh said HTTP ${res.status})`);
      const picked = pickedVersion(await res.text());
      const save = range || (picked ? `^${picked}` : "latest");
      for (const k of ["dependencies", "devDependencies"]) if (k !== field) delete (pkg[k] as Record<string, string> | undefined)?.[name];
      const into = ((pkg[field] as Record<string, string> | undefined) ?? {});
      into[name] = save;
      pkg[field] = Object.fromEntries(Object.entries(into).sort(([a], [b]) => a.localeCompare(b)));
      lines.push(`added ${name}@${save}${picked && picked !== save.replace(/^\^/, "") ? ` (esm.sh serves ${picked})` : ""}`);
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
 * Runs JavaScript in a throwaway Worker with fetch and friends switched off. Plain code is eval'd (the last expression's
 * value is printed); a linked module (esm.ts) is imported after its setup code, so its imports still load from esm.sh.
 */
function runJs(
  job: string | { pre: string; main: string },
  ms = 10_000,
  onFs?: (op: string, args: unknown[]) => Promise<unknown>,
): Promise<Result> {
  if (typeof Worker === "undefined") return Promise.resolve(fail("node: no JavaScript sandbox here"));
  const src = `
    for (const k of ["fetch", "XMLHttpRequest", "WebSocket", "EventSource", "importScripts"]) self[k] = () => { throw new Error(k + " is off here"); };
    const out = [];
    const show = (v) => typeof v === "string" ? v : (() => { try { return JSON.stringify(v); } catch { return String(v); } })();
    console.log = console.info = console.warn = console.error = (...a) => out.push(a.map(show).join(" "));
    // node:fs (nodefs.ts) asks the page: each call is a message, answered by id.
    const pending = new Map();
    let nextId = 0;
    self.__beep_fs = (op, args) => new Promise((ok, no) => { const id = ++nextId; pending.set(id, { ok, no }); postMessage({ fs: id, op, args }); });
    self.onmessage = async (e) => {
      if (e.data && e.data.fsReply) {
        const p = pending.get(e.data.fsReply);
        pending.delete(e.data.fsReply);
        if (p) e.data.error ? p.no(Object.assign(new Error(e.data.error.message), e.data.error)) : p.ok(e.data.value);
        return;
      }
      try {
        let value;
        if (typeof e.data === "string") value = await (0, eval)(e.data);
        else {
          if (e.data.pre) await (0, eval)("(async () => {\\n" + e.data.pre + "\\n})()");
          await import(e.data.main);
        }
        postMessage({ out, value: value === undefined ? undefined : show(value) });
      } catch (err) {
        if (err && err.isExit) postMessage({ out, exit: err.exitCode });
        else postMessage({ out, error: String(err && err.stack || err) });
      }
    };`;
  const url = URL.createObjectURL(new Blob([src], { type: "text/javascript" }));
  const worker = new Worker(url);
  return new Promise((done) => {
    const finish = (r: Result) => { clearTimeout(timer); worker.terminate(); URL.revokeObjectURL(url); done(r); };
    const timer = setTimeout(() => finish(fail(`node: stopped after ${ms / 1000} seconds`)), ms);
    type Msg = { out: string[]; value?: string; error?: string; exit?: number } | { fs: number; op: string; args: unknown[] };
    worker.onmessage = (e: MessageEvent<Msg>) => {
      if ("fs" in e.data) {
        const { fs: id, op, args } = e.data;
        const answer = onFs ? onFs(op, args) : Promise.reject(Object.assign(new Error("fs isn't available here"), { code: "ENOSYS" }));
        answer.then(
          (value) => worker.postMessage({ fsReply: id, value }),
          (err: Error & { code?: string; syscall?: string; path?: string }) =>
            worker.postMessage({ fsReply: id, error: { message: err.message, code: err.code, syscall: err.syscall, path: err.path } }),
        );
        return;
      }
      const { out, value, error, exit } = e.data;
      const stdout = [...out, ...(value !== undefined && !out.length ? [value] : [])].join("\n");
      const text = stdout ? stdout + "\n" : "";
      if (exit !== undefined) finish({ stdout: text, stderr: "", exitCode: exit });
      else finish(error ? { stdout: text, stderr: error + "\n", exitCode: 1 } : say(stdout));
    };
    worker.postMessage(job);
  });
}
