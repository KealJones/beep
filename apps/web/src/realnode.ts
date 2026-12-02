// Real Node for the bash tool: node, npm, npx, pnpm, yarn, tsc and vitest run in StackBlitz's WebContainer (Node.js in
// this tab) when Settings → Real Node is on (isolation.ts). They're just-bash commands like git, so pipes, &&, cd and
// redirects around them work as usual; only the program itself runs in the container.
//
// The container has its own files. Before a run, the project (the clone's root under /repos, else the outermost folder
// with a package.json, else the folder you're in) is copied in from the shell's disk, without node_modules and .git,
// and only what changed after the first time. After the run, the files it changed come back, except node_modules and
// what .gitignore ignores (unless COPY_BACK=all). node_modules lives only in the container, until the page reloads.
// Loaded only when a real Node command runs (tools.ts), like @webcontainer/api (isolation.ts).

import { RUN_TIMEOUT_MS } from "./isolation.ts";

/** Output kept: the start and the end, like a job's output. */
export const OUTPUT_CAP = 20_000;
const HEAD = 4_000;
/** A project bigger than this isn't copied in. */
export const MAX_FILES = 5_000;
export const MAX_BYTES = 64 * 1024 * 1024;
const SKIP = new Set(["node_modules", ".git"]);

/** The parts of a WebContainer this uses, so tests can pass a fake. Paths are relative to its workdir. */
export interface NodeBox {
  workdir: string;
  path: string;
  fs: {
    readdir(path: string, options: { withFileTypes: true }): Promise<{ name: string; isFile(): boolean; isDirectory(): boolean }[]>;
    readFile(path: string): Promise<Uint8Array>;
    writeFile(path: string, data: Uint8Array): Promise<void>;
    mkdir(path: string, options: { recursive: true }): Promise<unknown>;
    rm(path: string, options: { force?: boolean; recursive?: boolean }): Promise<void>;
  };
  spawn(command: string, args: string[], options: { cwd?: string; env?: Record<string, string>; terminal?: { cols: number; rows: number } }): Promise<{
    output: ReadableStream<string>;
    input: WritableStream<string>;
    exit: Promise<number>;
    kill(): void;
  }>;
  /** A server in the container opened or closed a port; `url` is where the page can reach it. */
  on?(event: "port", listener: (port: number, type: "open" | "close", url: string) => void): () => void;
}

/**
 * Vite runs $BROWSER (a .js file) with node to open a page: `vite --open`, and Vitest's preview provider (browser mode)
 * opening its test page. This one prints the address for runInBox to open in the page.
 */
const OPENER = "beep-open.js";
const OPENER_SRC = `console.log("[beep] open " + process.argv[process.argv.length - 1]);\n`;
const OPEN_LINE = /\[beep\] open (\S+)/;

/** A localhost address in the container: its port and the rest (null for any other address). */
export function localAddress(url: string): { port: number; rest: string } | null {
  const m = /^https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\])(?::(\d+))?(\/.*)?$/.exec(url);
  return m ? { port: Number(m[1] ?? 80), rest: m[2] ?? "/" } : null;
}

/** The shell's files as just-bash sees them (WorkspaceFs). */
export interface ShellFs {
  readdir(path: string): Promise<string[]>;
  stat(path: string): Promise<{ isFile: boolean; isDirectory: boolean; size: number; mtime: Date }>;
  readFileBuffer(path: string): Promise<Uint8Array>;
  writeFile(path: string, data: Uint8Array): Promise<void>;
  mkdir(path: string, options: { recursive: boolean }): Promise<void>;
  rm(path: string, options: { force?: boolean; recursive?: boolean }): Promise<void>;
  exists(path: string): Promise<boolean>;
}

/** What was last copied either way, by shell path: the shell file's size and mtime, and a hash of its bytes. */
const synced = new Map<string, { sig: string; hash: string }>();
/** New files and folders .gitignore ignores, left in the container: each is mentioned once. */
const leftInBox = new Map<string, string>();
/** Folders made in the container. */
const madeDirs = new Set<string>();
/** Copies in and back take turns, so two runs can't interleave them. */
let queue: Promise<unknown> = Promise.resolve();
/** How long a copy may take before it gives up, so a stuck container can't hold the queue (or the shell) forever. */
export const COPY_TIMEOUT_MS = 2 * 60_000;
const inTurn = <T>(f: () => Promise<T>, ms = COPY_TIMEOUT_MS): Promise<T> => {
  const timed = () =>
    new Promise<T>((done, fail) => {
      const timer = setTimeout(() => fail(new Error(`the container didn't answer for ${ms / 1000} seconds`)), ms);
      f().then(done, fail).finally(() => clearTimeout(timer));
    });
  const next = queue.then(timed, timed);
  queue = next.catch(() => {});
  return next;
};

/** Forget what was copied (a new container, or tests). */
export function resetRealNode() {
  synced.clear();
  leftInBox.clear();
  madeDirs.clear();
}

/** "/repos/x/a.js" → "repos/x/a.js", the same file in the container. */
export const toBox = (p: string) => p.replace(/^\/+/, "");
const parentOf = (p: string) => p.slice(0, p.lastIndexOf("/")) || "/";
const under = (p: string, root: string) => root === "/" || p === root || p.startsWith(root + "/");

/** FNV-1a over the bytes, with the length: enough to tell a changed file. */
export function hashOf(data: Uint8Array): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < data.length; i++) h = Math.imul(h ^ data[i]!, 0x01000193);
  return `${data.length}:${(h >>> 0).toString(16)}`;
}

/**
 * The folder a command's files come from: the clone's root under /repos (monorepos need all of it), else the outermost
 * folder with a package.json between cwd and /home (or /tmp), else cwd itself. Null at / and /repos.
 */
export async function projectRoot(fs: Pick<ShellFs, "exists">, cwd: string): Promise<string | null> {
  const repo = /^\/repos\/[^/]+/.exec(cwd);
  if (repo) return repo[0];
  const top = "/" + (cwd.split("/")[1] ?? "");
  if (cwd === "/" || top === "/repos") return null;
  let found: string | null = null;
  for (let dir = cwd; under(dir, top); dir = parentOf(dir)) {
    if (await fs.exists(`${dir === "/" ? "" : dir}/package.json`)) found = dir;
    if (dir === top) break;
  }
  return found ?? cwd;
}

export interface SyncIn {
  /** Files in the project. */
  files: number;
  /** Files copied in this time. */
  sent: number;
  /** Files removed from the container because they're gone from the shell. */
  removed: number;
}

/** Copies the project into the container: new and changed files, and removes files deleted since the last copy. */
export function syncIn(fs: ShellFs, box: NodeBox, root: string, ms = COPY_TIMEOUT_MS): Promise<SyncIn> {
  return inTurn(async () => {
    const seen = new Set<string>();
    const todo: { path: string; sig: string }[] = [];
    let bytes = 0;
    const walk = async (dir: string): Promise<void> => {
      for (const name of await fs.readdir(dir)) {
        if (SKIP.has(name)) continue;
        const p = `${dir === "/" ? "" : dir}/${name}`;
        const st = await fs.stat(p).catch(() => null);
        if (!st) continue;
        if (st.isDirectory) {
          await walk(p);
          continue;
        }
        seen.add(p);
        bytes += st.size;
        if (seen.size > MAX_FILES || bytes > MAX_BYTES)
          throw new Error(`${root} is too big to copy into the container (over ${MAX_FILES} files or ${MAX_BYTES / 1024 / 1024} MB). cd into the project's own folder first.`);
        const sig = `${st.size}:${+st.mtime}`;
        if (synced.get(p)?.sig !== sig) todo.push({ path: p, sig });
      }
    };
    await walk(root);
    await mkdirs(box, root);
    for (const { path, sig } of todo) {
      const data = await fs.readFileBuffer(path);
      await mkdirs(box, parentOf(path));
      await box.fs.writeFile(toBox(path), data);
      synced.set(path, { sig, hash: hashOf(data) });
    }
    let removed = 0;
    for (const p of [...synced.keys()])
      if (under(p, root) && !seen.has(p)) {
        await box.fs.rm(toBox(p), { force: true });
        synced.delete(p);
        removed++;
      }
    return { files: seen.size, sent: todo.length, removed };
  }, ms);
}

async function mkdirs(box: NodeBox, dir: string) {
  if (dir === "/" || madeDirs.has(dir)) return;
  await box.fs.mkdir(toBox(dir), { recursive: true });
  for (let d = dir; d !== "/"; d = parentOf(d)) madeDirs.add(d);
}

/** Whether .gitignore ignores a shell path (a folder when `dir`). */
export type Ignored = (path: string, dir: boolean) => Promise<boolean>;

export interface CopyBack {
  /** Shell paths written back (new or changed in the container). */
  changed: string[];
  /** Shell paths deleted because the command deleted them. */
  deleted: string[];
  /** New files and folders left in the container because .gitignore ignores them (folders end in /). */
  ignored: string[];
}

/**
 * Brings back what the command changed in the project: new and changed files, and deletions of files that were copied
 * in. Never node_modules or .git; files `ignored` says to skip (what .gitignore ignores) stay in the container.
 */
export function copyBack(fs: ShellFs, box: NodeBox, root: string, ignored: Ignored = async () => false, ms = COPY_TIMEOUT_MS): Promise<CopyBack> {
  return inTurn(async () => {
    const out: CopyBack = { changed: [], deleted: [], ignored: [] };
    const leave = (p: string, hash: string) => {
      if (!leftInBox.has(p)) out.ignored.push(p);
      leftInBox.set(p, hash);
    };
    const seen = new Set<string>();
    const walk = async (dir: string): Promise<void> => {
      const entries = await box.fs.readdir(toBox(dir), { withFileTypes: true }).catch(() => []);
      for (const e of entries) {
        if (SKIP.has(e.name)) continue;
        const p = `${dir === "/" ? "" : dir}/${e.name}`;
        if (e.isDirectory()) {
          // A folder .gitignore ignores (dist/, coverage/) that nothing was copied in from stays in the container whole.
          if (![...synced.keys()].some((s) => s.startsWith(p + "/")) && (await ignored(p, true))) leave(p + "/", "");
          else await walk(p);
          continue;
        }
        if (!e.isFile()) continue;
        seen.add(p);
        const data = await box.fs.readFile(toBox(p));
        const hash = hashOf(data);
        if (synced.get(p)?.hash === hash) continue;
        if (!synced.has(p) && (await ignored(p, false))) {
          leave(p, hash);
          continue;
        }
        await fs.mkdir(parentOf(p), { recursive: true });
        await fs.writeFile(p, data);
        const st = await fs.stat(p);
        synced.set(p, { sig: `${st.size}:${+st.mtime}`, hash });
        out.changed.push(p);
      }
    };
    await walk(root);
    for (const p of [...synced.keys()])
      if (under(p, root) && !seen.has(p)) {
        await fs.rm(p, { force: true });
        synced.delete(p);
        out.deleted.push(p);
      }
    for (const list of [out.changed, out.deleted, out.ignored]) list.sort();
    return out;
  }, ms);
}

/** Terminal output as plain text: no colors or cursor moves, \r\n as \n, and a line redrawn with \r as its last state. */
export function plainText(s: string): string {
  const text = s
    .replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b[@-Z\\-_]/g, "")
    .replace(/\r+\n/g, "\n");
  return text
    .split("\n")
    .map((line) => {
      const t = line.replace(/\r+$/, "");
      return t.slice(t.lastIndexOf("\r") + 1);
    })
    .join("\n");
}

/** At most `cap` characters: the first part and the end, with a note of what was cut between. */
export function capOutput(s: string, cap = OUTPUT_CAP): string {
  if (s.length <= cap) return s;
  const head = Math.min(HEAD, Math.floor(cap / 5));
  const tail = cap - head;
  return `${s.slice(0, head)}\n… ${s.length - head - tail} characters cut …\n${s.slice(-tail)}`;
}

/** Shell variables that belong to just-bash, not to the program. */
const SHELL_VARS = /^(HOME|PATH|PWD|OLDPWD|SHELL|SHLVL|USER|LOGNAME|HOSTNAME|TERM|IFS|PS\d|_|COPY_BACK)$/;

export interface RunOptions {
  /** The shell's cwd, links already followed. */
  cwd: string;
  /** Exported shell variables, passed on except the shell's own. */
  env?: Record<string, string>;
  stdin?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  /** Paths .gitignore ignores, left in the container. */
  ignored?: Ignored;
  /** How long copying in or back may take (tests shorten it). */
  copyTimeoutMs?: number;
  /**
   * Opens a page the program asked for (Vite's $BROWSER) in this tab, so Vitest's browser mode has a browser to run its
   * tests in; returns what closes it, called when the run ends. Left out, programs open nothing.
   */
  openPage?: (url: string) => () => void;
}

export interface RunResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

/** Runs one program in the container: copy in, run, copy back. stdout and stderr come back together (it's a terminal). */
export async function runInBox(box: NodeBox, fs: ShellFs, program: string, args: string[], o: RunOptions): Promise<RunResult> {
  const root = await projectRoot(fs, o.cwd);
  if (!root) return { stdout: "", stderr: `${program}: cd into a project folder first (under /repos or /home).\n`, exitCode: 1 };
  const notes: string[] = [];
  try {
    const s = await syncIn(fs, box, root, o.copyTimeoutMs);
    if (s.sent || s.removed) notes.push(`copied ${s.sent} of ${s.files} files from ${root} into the container${s.removed ? `, removed ${s.removed}` : ""}`);
  } catch (e) {
    return { stdout: "", stderr: `${program}: ${(e as Error).message}\n`, exitCode: 1 };
  }
  // Absolute shell paths mean the same files in the container, under its workdir; its paths come back the other way.
  const work = box.workdir.replace(/\/+$/, "");
  const mapArg = (a: string) => a.replace(/^(--?[\w-]+=)?(\/(?:home|repos|tmp)(?:\/|$))/, (_, flag = "", p) => `${flag}${work}${p}`);
  const bins = [];
  for (let d = o.cwd; under(d, root); d = parentOf(d)) {
    bins.push(`${work}${d}/node_modules/.bin`);
    if (d === root) break;
  }
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(o.env ?? {})) if (!SHELL_VARS.test(k)) env[k] = v;
  // CI keeps vitest and friends out of watch mode; npx installs nothing unless asked (-y), so it never sits on a prompt.
  Object.assign(env, { CI: "true", npm_config_yes: "false", NO_UPDATE_NOTIFIER: "1", npm_config_update_notifier: "false", ...env, PATH: [...bins, box.path].join(":") });

  // Pages the program asks to open: its localhost address becomes the container's address for that port, opened in
  // this tab until the run ends. A port can open just after the ask, so an ask waits for its port.
  const ports = new Map<number, string>();
  const asked: { port: number; rest: string }[] = [];
  const closers: (() => void)[] = [];
  const openAsked = () => {
    for (let i = asked.length - 1; i >= 0; i--) {
      const { port, rest } = asked[i]!;
      const base = ports.get(port);
      if (!base) continue;
      asked.splice(i, 1);
      const url = base.replace(/\/+$/, "") + rest;
      try {
        closers.push(o.openPage!(url));
        notes.push(`opened the page it asked for (port ${port}) in this tab while it ran`);
      } catch (e) {
        notes.push(`couldn't open the page it asked for (port ${port}): ${(e as Error)?.message ?? e}`);
      }
    }
  };
  let offPorts: (() => void) | undefined;
  if (o.openPage && box.on) {
    try {
      await box.fs.writeFile(OPENER, new TextEncoder().encode(OPENER_SRC));
      env.BROWSER ??= `${work}/${OPENER}`;
      offPorts = box.on("port", (port, type, url) => {
        if (type === "open") ports.set(port, url);
        else ports.delete(port);
        openAsked();
      });
    } catch {
      // No opener: programs open nothing, as before.
    }
  }
  let line = "";
  const watchOpens = (chunk: string) => {
    const lines = (line + chunk).split("\n");
    line = lines.pop() ?? "";
    for (const l of lines) {
      const m = OPEN_LINE.exec(l);
      const at = m && localAddress(m[1]!);
      if (at) asked.push(at), openAsked();
      else if (m) notes.push(`didn't open ${m[1]}: only the container's own servers open here`);
    }
  };

  const timeout = o.timeoutMs ?? RUN_TIMEOUT_MS;
  let raw = "";
  let dropped = 0;
  const keep = (chunk: string) => {
    if (offPorts) watchOpens(chunk);
    raw += chunk;
    // Long output keeps its start and its end; the middle goes as it comes, so memory stays small.
    if (raw.length > OUTPUT_CAP * 8) {
      const cut = raw.length - OUTPUT_CAP * 4;
      dropped += cut - HEAD * 2;
      raw = raw.slice(0, HEAD * 2) + raw.slice(cut);
    }
  };
  let stopped = "";
  let code: number;
  try {
    const proc = await box.spawn(program, args.map(mapArg), { cwd: toBox(o.cwd), env, terminal: { cols: 200, rows: 50 } });
    const reading = proc.output.pipeTo(new WritableStream({ write: keep })).catch(() => {});
    if (o.stdin) {
      // Through the terminal, then Ctrl-D, so `echo code | node` reads it.
      const w = proc.input.getWriter();
      await w.write(o.stdin.endsWith("\n") ? o.stdin : o.stdin + "\n");
      await w.write("\x04");
      w.releaseLock();
    }
    let onAbort = () => {};
    let timer: ReturnType<typeof setTimeout> | undefined;
    code = await new Promise<number>((done) => {
      const stop = (why: string, exit: number) => {
        stopped ||= why;
        try {
          proc.kill();
        } catch {
          // Already gone.
        }
        done(exit);
      };
      onAbort = () => stop("stopped", 130);
      if (o.signal?.aborted) onAbort();
      o.signal?.addEventListener("abort", onAbort);
      timer = setTimeout(() => stop(`stopped after ${timeout >= 60_000 ? `${timeout / 60_000} minutes` : `${timeout / 1000} seconds`}`, 124), timeout);
      proc.exit.then(done, () => done(1));
    });
    clearTimeout(timer);
    o.signal?.removeEventListener("abort", onAbort);
    await Promise.race([reading, new Promise((r) => setTimeout(r, 200))]);
  } catch (e) {
    return { stdout: "", stderr: `${program}: couldn't start in the container: ${(e as Error)?.message ?? e}\n`, exitCode: 127 };
  } finally {
    offPorts?.();
    for (const close of closers) {
      try {
        close();
      } catch {
        // Gone already.
      }
    }
  }

  let text = plainText(raw).split(`${work}/`).join("/");
  if (dropped) text = text.slice(0, HEAD * 2) + `\n… ${dropped} characters cut …\n` + text.slice(HEAD * 2);
  const stdout = capOutput(text);

  try {
    const back = await copyBack(fs, box, root, o.env?.COPY_BACK === "all" ? undefined : o.ignored, o.copyTimeoutMs);
    const rel = (p: string) => (p.startsWith(root + "/") ? p.slice(root.length + 1) : p);
    const list = (ps: string[]) => ps.slice(0, 8).map(rel).join(", ") + (ps.length > 8 ? ` and ${ps.length - 8} more` : "");
    if (back.changed.length) notes.push(`copied back ${list(back.changed)}`);
    if (back.deleted.length) notes.push(`deleted ${list(back.deleted)}, as the command did`);
    if (back.ignored.length) notes.push(`left ${list(back.ignored)} in the container, since .gitignore ignores ${back.ignored.length === 1 ? "it" : "them"} (COPY_BACK=all before the command brings ${back.ignored.length === 1 ? "it" : "them"} back)`);
  } catch (e) {
    notes.push(`couldn't copy changes back: ${(e as Error)?.message ?? e}`);
  }
  if (stopped) notes.push(stopped);
  const stderr = notes.length ? `real Node: ${notes.join("; ")}.\n` : "";
  return { stdout: stdout && !stdout.endsWith("\n") ? stdout + "\n" : stdout, stderr, exitCode: code };
}
