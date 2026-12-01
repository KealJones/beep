/**
 * The real TypeScript compiler (the project's own version, from esm.sh) on a ts.System over the shell's files and
 * node_modules from the CDN (cdnfs.ts), so lib.*.d.ts, packages' own types and @types/* load as tsc asks for them.
 * tsc's own command line runs unchanged (ts.executeCommandLine), so its flags, tsconfig handling and output are tsc's.
 */

/** The bits of node:fs the system uses for the shell's files (sync calls: tsc is synchronous). */
export interface SyncFs {
  readFileSync(p: string, enc?: string): string | Uint8Array;
  writeFileSync(p: string, data: string): void;
  statSync(p: string, o?: { throwIfNoEntry?: boolean }): { isFile(): boolean; isDirectory(): boolean; size: number; mtime: Date } | undefined;
  readdirSync(p: string): string[];
  mkdirSync(p: string, o?: { recursive?: boolean }): unknown;
  unlinkSync(p: string): void;
}

/** node_modules from the CDN (CdnFs): what it answers for, and the links back to workspace folders. */
export interface CdnLike {
  covers(p: string): boolean;
  redirect(p: string): string | null;
  /** The folder a workspace link at exactly `p` points to (node_modules/@w/lib → packages/lib). */
  linkAt(p: string): string | null;
  statSync(p: string): { dir: boolean; size: number } | null;
  readdirSync(p: string): string[] | null;
  readFileSync(p: string): Uint8Array | null;
}

export type Entry = { dir: boolean; size: number; mtime?: Date };

/** One view of the files tsc sees: node_modules paths from the CDN, workspace links followed, the rest from fs. */
export interface ToolFs {
  stat(p: string): Entry | null;
  read(p: string): string | undefined;
  bytes(p: string): Uint8Array | undefined;
  /** A workspace link's target, as a symlink would give it (null for anything else). */
  link(p: string): string | null;
  list(p: string): string[];
  write(p: string, data: string): void;
  mkdir(p: string): void;
  remove(p: string): void;
  realpath(p: string): string;
}

const dirOf = (p: string) => p.slice(0, p.lastIndexOf("/")) || "/";
const utf8 = new TextDecoder();

export function toolFs(fs: SyncFs, cdn: CdnLike | null): ToolFs {
  // A path inside a workspace link is the same path in the linked folder, like Node's realpath of a symlink.
  const real = (p: string): string => {
    if (!cdn?.covers(p)) return p;
    const to = cdn.redirect(p);
    return to ? real(to) : p;
  };
  const fromCdn = (p: string) => Boolean(cdn?.covers(p)) && !cdn!.redirect(p);
  const stats = new Map<string, Entry | null>();
  const local = (p: string): Entry | null => {
    try {
      const s = fs.statSync(p, { throwIfNoEntry: false });
      return s ? { dir: s.isDirectory(), size: s.size, mtime: s.mtime } : null;
    } catch {
      return null;
    }
  };
  return {
    stat(p) {
      if (fromCdn(p)) {
        if (!stats.has(p)) stats.set(p, cdn!.statSync(p));
        return stats.get(p)!;
      }
      return local(real(p));
    },
    read(p) {
      if (fromCdn(p)) {
        const b = cdn!.readFileSync(p);
        return b ? utf8.decode(b) : undefined;
      }
      try {
        const d = fs.readFileSync(real(p), "utf8");
        return typeof d === "string" ? d : utf8.decode(d);
      } catch {
        return undefined;
      }
    },
    bytes(p) {
      if (fromCdn(p)) return cdn!.readFileSync(p) ?? undefined;
      try {
        const d = fs.readFileSync(real(p));
        return typeof d === "string" ? new TextEncoder().encode(d) : new Uint8Array(d);
      } catch {
        return undefined;
      }
    },
    link: (p) => (cdn?.covers(p) ? cdn.linkAt(p) : null),
    list(p) {
      if (fromCdn(p)) return cdn!.readdirSync(p) ?? [];
      let names: string[] = [];
      try {
        names = fs.readdirSync(real(p)).map(String);
      } catch {
        // Missing: maybe only node_modules is there.
      }
      // A folder with packages under it lists its node_modules, which only the CDN has.
      const more = cdn?.readdirSync(real(p)) ?? [];
      return more.length ? [...new Set([...names, ...more])].sort() : names;
    },
    write(p, data) {
      const r = real(p);
      if (!local(dirOf(r))) fs.mkdirSync(dirOf(r), { recursive: true });
      fs.writeFileSync(r, data);
    },
    mkdir: (p) => void fs.mkdirSync(real(p), { recursive: true }),
    remove(p) {
      try {
        fs.unlinkSync(real(p));
      } catch {
        // Already gone.
      }
    },
    realpath: real,
  };
}

// The TypeScript API surface used here (typed loosely: whichever version the project pins).
export type TS = {
  version: string;
  executeCommandLine(sys: unknown, cb: (p: unknown) => void, args: string[]): void;
  matchFiles(path: string, extensions: readonly string[] | undefined, excludes: readonly string[] | undefined, includes: readonly string[] | undefined, useCase: boolean, cwd: string, depth: number | undefined, entries: (p: string) => { files: string[]; directories: string[] }, realpath: (p: string) => string): string[];
  setSys?(s: unknown): void;
};

export type TscOut = { write(s: string): void };

/** The thrown value that ends a run (tsc calls sys.exit). */
export class Exit {
  readonly code: number;
  constructor(code: number) {
    this.code = code;
  }
}

export type TscOpts = { cwd: string; args: string[]; tsDir: string; out: TscOut; env?: Record<string, string> };

/** `p` against `cwd`, with . and .. resolved (Node's fs takes paths relative to the process's folder). */
export function absPath(cwd: string, p: string) {
  const out: string[] = [];
  for (const part of (p.startsWith("/") ? p : `${cwd}/${p}`).split("/")) {
    if (part === "..") out.pop();
    else if (part && part !== ".") out.push(part);
  }
  return "/" + out.join("/");
}

/** `fs` taking paths relative to `cwd` too. */
function relativeTo(cwd: string, fs: ToolFs): ToolFs {
  const a = (p: string) => absPath(cwd, p);
  return {
    stat: (p) => fs.stat(a(p)),
    read: (p) => fs.read(a(p)),
    bytes: (p) => fs.bytes(a(p)),
    link: (p) => fs.link(a(p)),
    list: (p) => fs.list(a(p)),
    write: (p, d) => fs.write(a(p), d),
    mkdir: (p) => fs.mkdir(a(p)),
    remove: (p) => fs.remove(a(p)),
    realpath: (p) => fs.realpath(a(p)),
  };
}

/** A ts.System like Node's (ts.sys) on `files`. */
export function tsSystem(ts: TS, fs: ToolFs, o: TscOpts) {
  const files = relativeTo(o.cwd, fs);
  const entries = (p: string) => {
    const out = { files: [] as string[], directories: [] as string[] };
    for (const n of files.list(p).slice().sort()) {
      const s = files.stat(p === "/" ? `/${n}` : `${p}/${n}`);
      if (s?.dir) out.directories.push(n);
      else if (s) out.files.push(n);
    }
    return out;
  };
  return {
    args: o.args,
    newLine: "\n",
    useCaseSensitiveFileNames: true,
    write: (s: string) => o.out.write(s),
    writeOutputIsTTY: () => false,
    getWidthOfTerminal: () => 120,
    readFile: (p: string) => files.read(p),
    getFileSize: (p: string) => files.stat(p)?.size ?? 0,
    writeFile: (p: string, data: string, bom?: boolean) => files.write(p, bom ? "﻿" + data : data),
    resolvePath: (p: string) => p,
    fileExists: (p: string) => files.stat(p)?.dir === false,
    directoryExists: (p: string) => files.stat(p)?.dir === true,
    createDirectory: (p: string) => files.mkdir(p),
    getExecutingFilePath: () => `${o.tsDir}/lib/tsc.js`,
    getCurrentDirectory: () => o.cwd,
    getDirectories: (p: string) => entries(p).directories,
    readDirectory: (p: string, exts?: readonly string[], excl?: readonly string[], incl?: readonly string[], depth?: number) =>
      ts.matchFiles(p, exts, excl, incl, true, o.cwd, depth, entries, files.realpath),
    getModifiedTime: (p: string) => files.stat(p)?.mtime ?? (files.stat(p) ? new Date(0) : undefined),
    setModifiedTime: () => {},
    deleteFile: (p: string) => files.remove(p),
    realpath: files.realpath,
    getEnvironmentVariable: (k: string) => o.env?.[k] ?? "",
    now: () => new Date(),
    exit(code?: number) {
      throw new Exit(code ?? 0);
    },
    clearScreen: () => {},
    base64decode: (s: string) => utf8.decode(Uint8Array.from(atob(s), (c) => c.charCodeAt(0))),
    base64encode: (s: string) => btoa(Array.from(new TextEncoder().encode(s), (b) => String.fromCharCode(b)).join("")),
  };
}

/** Runs tsc's command line; returns its exit code. */
export function runTsc(ts: TS, files: ToolFs, o: TscOpts): number {
  const sys = tsSystem(ts, files, o);
  ts.setSys?.(sys);
  try {
    ts.executeCommandLine(sys, () => {}, o.args);
  } catch (e) {
    if (e instanceof Exit) return e.code;
    throw e;
  }
  return 0;
}
