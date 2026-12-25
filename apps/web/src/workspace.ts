// The files the shell sees, after Squiggle's WorkspaceFs (app/src/tools/bash.js), simplified for Beep:
//   /home/…   the user's files, kept in this browser (LightningFS on IndexedDB, "beep-fs")
//   /repos/…  git clones, kept the same way
//   anything else (/tmp, and the /bin, /usr/bin, /dev, /proc just-bash sets up for itself): in memory, for the page
// `.git` folders stay out of reach: git (gitcli.js) manages them. Directory links (ln -s, and `git clone URL /tmp/x`,
// which clones into /repos and links /tmp/x there) live for the page, like /tmp.

import type { IFileSystem } from "just-bash/browser";

/** fs.promises as LightningFS and Node both have it. */
export interface Pfs {
  readFile(p: string, opts?: unknown): Promise<any>;
  writeFile(p: string, data: string | Uint8Array, opts?: unknown): Promise<void>;
  unlink(p: string): Promise<void>;
  readdir(p: string): Promise<string[]>;
  mkdir(p: string): Promise<void>;
  rmdir(p: string): Promise<void>;
  rename?(from: string, to: string): Promise<void>;
  stat(p: string): Promise<{ isDirectory(): boolean; size: number; mtimeMs: number; mode: number }>;
  lstat(p: string): Promise<{ isDirectory(): boolean; isSymbolicLink(): boolean; size: number; mtimeMs: number; mode: number }>;
  flush?(): Promise<void>;
}

/** Where /home and /repos live, plus isomorphic-git for them. Node tests pass a stand-in on a temp folder. */
export interface Disk {
  fs: { promises: Pfs };
  git: typeof import("isomorphic-git");
  http: unknown;
}

let opened: Promise<Disk> | null = null;
/** The browser's disk: one LightningFS for Beep. Loaded on first use. */
export function openDisk(): Promise<Disk> {
  return (opened ??= (async () => {
    // isomorphic-git needs Buffer, which browsers don't have.
    const g = globalThis as { Buffer?: unknown };
    if (!g.Buffer) g.Buffer = (await import("buffer")).Buffer;
    const [{ default: LightningFS }, git, { default: http }] = await Promise.all([import("@isomorphic-git/lightning-fs"), import("isomorphic-git"), import("isomorphic-git/http/web")]);
    return { fs: new LightningFS("beep-fs") as unknown as Disk["fs"], git, http };
  })());
}

export function normalize(p: string) {
  const parts: string[] = [];
  for (const seg of String(p || "/").split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") parts.pop();
    else parts.push(seg);
  }
  return "/" + parts.join("/");
}
export const resolve = (base: string, p: string) => normalize(String(p).startsWith("/") ? p : `${base || "/"}/${p}`);

export function followLinks(path: string, links: Map<string, string>) {
  const p = normalize(path);
  for (const [from, to] of links) if (p === from || p.startsWith(from + "/")) return to + p.slice(from.length);
  return p;
}

const MESSAGES: Record<string, string> = { ENOENT: "no such file or directory", EISDIR: "illegal operation on a directory", EACCES: "permission denied", ENOTSUP: "operation not supported", EEXIST: "file already exists", EINVAL: "invalid argument" };
const err = (code: string, op: string, path: string) => Object.assign(new Error(`${code}: ${MESSAGES[code] ?? code}, ${op} '${path}'`), { code });

/** Files written under /repos since the page opened: git status re-hashes them (a same-size edit in the same second looks unchanged). */
export const written = new Set<string>();

type Where = { kind: "root" | "disk" | "tmp" | "denied"; p: string };
function locate(path: string): Where {
  const p = normalize(path);
  if (p === "/") return { kind: "root", p };
  const parts = p.split("/").slice(1);
  if (parts[0] !== "home" && parts[0] !== "repos") return { kind: "tmp", p };
  return { kind: parts.includes(".git") ? "denied" : "disk", p };
}
const bytes = (c: string | Uint8Array, options?: unknown) => {
  const enc = typeof options === "string" ? options : (options as { encoding?: string } | undefined)?.encoding;
  // A "binary" string is one character per byte (just-bash writes redirects that way): back to bytes, so UTF-8 lands as UTF-8.
  return typeof c === "string" && (enc === "binary" || enc === "latin1") ? Uint8Array.from(c, (ch) => ch.charCodeAt(0) & 255) : c;
};
const DIR = (p: string) => ({ isFile: false, isDirectory: true, isSymbolicLink: false, mode: 0o755, size: 0, mtime: new Date(), identity: p });

/** just-bash's IFileSystem over /home and /repos on `disk`, and `tmp` (an InMemoryFs) for everything else. */
export class WorkspaceFs {
  index: string[] = ["/", "/home", "/repos"];
  pfs: Pfs;
  tmp: IFileSystem;
  links: Map<string, string>;
  constructor(disk: Disk, tmp: IFileSystem, links: Map<string, string>) {
    this.pfs = disk.fs.promises;
    this.tmp = tmp;
    this.links = links;
  }

  at(path: string) {
    return locate(followLinks(path, this.links));
  }

  /** Every path under /home and /repos, for globs and find. */
  async refreshIndex(cap = 4000) {
    const out = ["/", "/home", "/repos"];
    const walk = async (dir: string): Promise<void> => {
      for (const n of (await this.pfs.readdir(dir).catch(() => [])).sort()) {
        if (n === ".git" || out.length >= cap) continue;
        const p = `${dir}/${n}`;
        out.push(p);
        if ((await this.pfs.stat(p).catch(() => null))?.isDirectory()) await walk(p);
      }
    };
    await walk("/home");
    await walk("/repos");
    this.index = out;
  }

  resolvePath(base: string, p: string) {
    return resolve(base, p);
  }
  getAllPaths() {
    return [...new Set([...this.index, ...this.tmp.getAllPaths()])];
  }

  async readFile(path: string, options?: never) {
    const at = this.at(path);
    if (at.kind === "tmp") return this.tmp.readFile(at.p, options);
    if (at.kind === "disk") {
      try {
        return await this.pfs.readFile(at.p, "utf8");
      } catch {
        throw err((await this.isDir(at.p)) ? "EISDIR" : "ENOENT", "open", path);
      }
    }
    throw err(at.kind === "root" ? "EISDIR" : "EACCES", "open", path);
  }
  async readFileBuffer(path: string): Promise<Uint8Array> {
    const at = this.at(path);
    if (at.kind === "tmp") return this.tmp.readFileBuffer(at.p);
    if (at.kind === "disk") {
      try {
        return new Uint8Array(await this.pfs.readFile(at.p));
      } catch {
        throw err((await this.isDir(at.p)) ? "EISDIR" : "ENOENT", "open", path);
      }
    }
    throw err(at.kind === "root" ? "EISDIR" : "EACCES", "open", path);
  }
  // cat and friends use readFileBytes when there is one ("binary" strings, one char per byte).
  async readFileBytes(path: string) {
    const at = this.at(path);
    if (at.kind === "tmp" && this.tmp.readFileBytes) return this.tmp.readFileBytes(at.p);
    const buf = await this.readFileBuffer(path);
    let out = "";
    for (let i = 0; i < buf.length; i += 8192) out += String.fromCharCode(...buf.subarray(i, i + 8192));
    return out as never;
  }

  async writeFile(path: string, content: string | Uint8Array, options?: never) {
    const at = this.at(path);
    if (at.kind === "tmp") return this.tmp.writeFile(at.p, content, options);
    if (at.kind !== "disk") throw err(at.kind === "root" ? "EISDIR" : "EACCES", "write", path);
    if (at.p === "/home" || at.p === "/repos" || /^\/repos\/[^/]+$/.test(at.p)) throw err("EISDIR", "write", path);
    const parent = at.p.slice(0, at.p.lastIndexOf("/"));
    if (!(await this.isDir(parent))) throw err("ENOENT", "open", path);
    await this.pfs.writeFile(at.p, bytes(content, options), typeof content === "string" && !options ? "utf8" : undefined);
    if (at.p.startsWith("/repos/")) written.add(at.p);
    this.note(at.p);
  }
  async appendFile(path: string, content: string | Uint8Array, options?: never) {
    const at = this.at(path);
    if (at.kind === "tmp") return this.tmp.appendFile(at.p, content, options);
    const add = bytes(content, options);
    let before: Uint8Array = new Uint8Array();
    try {
      before = await this.readFileBuffer(path);
    } catch (e) {
      if ((e as { code?: string }).code !== "ENOENT") throw e;
    }
    const more = typeof add === "string" ? new TextEncoder().encode(add) : add;
    const all = new Uint8Array(before.length + more.length);
    all.set(before);
    all.set(more, before.length);
    return this.writeFile(path, all);
  }

  async isDir(p: string) {
    if (p === "/" || p === "/home" || p === "/repos") return true;
    return Boolean((await this.pfs.stat(p).catch(() => null))?.isDirectory());
  }
  async exists(path: string) {
    return this.stat(path).then(() => true, () => false);
  }
  async stat(path: string) {
    const at = this.at(path);
    if (at.kind === "tmp") return this.tmp.stat(at.p);
    if (at.kind === "root") return DIR(at.p);
    // Inside .git: EACCES when it's there, ENOENT when it isn't (like any missing path; globbers skip those).
    if (at.kind === "denied") throw err((await this.pfs.stat(at.p).catch(() => null)) ? "EACCES" : "ENOENT", "stat", path);
    const s = await this.pfs.stat(at.p).catch(() => null);
    if (!s) {
      if (at.p === "/home" || at.p === "/repos") return DIR(at.p);
      throw err("ENOENT", "stat", path);
    }
    const dir = s.isDirectory();
    // `identity` (the path: no links on disk) saves ls a realpath call per directory.
    return { isFile: !dir, isDirectory: dir, isSymbolicLink: false, mode: (s.mode & 0o777) || (dir ? 0o755 : 0o644), size: s.size || 0, mtime: new Date(s.mtimeMs || Date.now()), identity: at.p };
  }
  lstat(path: string) {
    return this.stat(path);
  }

  async mkdir(path: string, options: { recursive?: boolean } = {}) {
    const at = this.at(path);
    if (at.kind === "tmp") return this.tmp.mkdir(at.p, options);
    if (at.kind !== "disk") throw err(at.kind === "root" ? "EEXIST" : "EACCES", "mkdir", path);
    if (await this.exists(path)) {
      if (options.recursive) return;
      throw err("EEXIST", "mkdir", path);
    }
    const parent = at.p.slice(0, at.p.lastIndexOf("/"));
    if (!options.recursive && !(await this.isDir(parent))) throw err("ENOENT", "mkdir", path);
    let cur = "";
    for (const part of at.p.split("/").filter(Boolean)) {
      cur += "/" + part;
      await this.pfs.mkdir(cur).catch((e: { code?: string }) => {
        if (e.code !== "EEXIST") throw e;
      });
    }
    this.note(at.p);
  }

  async readdir(path: string) {
    const at = this.at(path);
    if (at.kind === "tmp") return this.tmp.readdir(at.p);
    if (at.kind === "root") return [...new Set(["home", "repos", ...(await this.tmp.readdir("/").catch(() => []))])].sort();
    if (at.kind === "denied") throw err("EACCES", "scandir", path);
    try {
      return (await this.pfs.readdir(at.p)).filter((n) => n !== ".git").sort();
    } catch {
      if (at.p === "/home" || at.p === "/repos") return [];
      throw err("ENOENT", "scandir", path);
    }
  }
  async readdirWithFileTypes(path: string) {
    const at = this.at(path);
    if (at.kind === "tmp" && this.tmp.readdirWithFileTypes) return this.tmp.readdirWithFileTypes(at.p);
    const base = normalize(path);
    return Promise.all(
      (await this.readdir(path)).map(async (name) => {
        const s = await this.stat(`${base === "/" ? "" : base}/${name}`).catch(() => null);
        return { name, isFile: Boolean(s?.isFile), isDirectory: Boolean(s?.isDirectory), isSymbolicLink: false };
      }),
    );
  }

  async rm(path: string, options: { recursive?: boolean; force?: boolean } = {}) {
    const at = this.at(path);
    if (at.kind === "tmp") return this.tmp.rm(at.p, options);
    if (at.kind !== "disk" || at.p === "/home" || at.p === "/repos") throw err("EACCES", "rm", path);
    if (!(await this.exists(path))) {
      if (options.force) return;
      throw err("ENOENT", "rm", path);
    }
    const remove = async (p: string): Promise<void> => {
      if (await this.isDir(p)) {
        for (const n of await this.pfs.readdir(p)) await remove(`${p}/${n}`);
        await this.pfs.rmdir(p);
      } else await this.pfs.unlink(p);
    };
    if (await this.isDir(at.p)) {
      if (!options.recursive) throw err("EISDIR", "rm", path);
      // Removing a whole clone takes its .git too; inside a clone, rm -r leaves no .git to remove.
    }
    await remove(at.p);
    this.index = this.index.filter((p) => p !== at.p && !p.startsWith(at.p + "/"));
  }
  async cp(src: string, dest: string, options: { recursive?: boolean } = {}): Promise<void> {
    const s = await this.stat(src);
    if (s.isDirectory) {
      if (!options.recursive) throw err("EISDIR", "cp", src);
      await this.mkdir(dest, { recursive: true });
      for (const n of await this.readdir(src)) await this.cp(`${normalize(src)}/${n}`, `${normalize(dest)}/${n}`, options);
      return;
    }
    await this.writeFile(dest, await this.readFileBuffer(src));
  }
  async mv(src: string, dest: string) {
    const from = this.at(src);
    const to = this.at(dest);
    if (from.p === "/home" || from.p === "/repos") throw err("EACCES", "rename", src);
    if (from.p === to.p) return void (await this.stat(src));
    if (to.p.startsWith(from.p + "/")) throw err("EINVAL", "rename", src);
    if (from.kind === "disk" && (await this.isDir(from.p))) {
      // A clone works only under /repos, so it isn't moved out from there.
      if (this.pfs.rename && to.kind === "disk" && !(await this.exists(dest)) && (to.p.startsWith("/repos/") || !(await this.holdsGit(from.p)))) {
        const parent = to.p.slice(0, to.p.lastIndexOf("/"));
        await this.mkdir(parent, { recursive: true });
        if (!(await this.isDir(parent))) throw err("ENOENT", "rename", dest);
        await this.pfs.rename(from.p, to.p);
        const moved = (p: string) => (p === from.p || p.startsWith(from.p + "/") ? to.p + p.slice(from.p.length) : p);
        this.index = this.index.map(moved);
        this.note(to.p);
        for (const p of [...written]) if (moved(p) !== p) written.delete(p), written.add(moved(p));
        return;
      }
      // The copy below leaves .git out, so a clone would lose its commits.
      if (await this.holdsGit(from.p)) throw new Error(`${from.p} has a git clone in it, which can only move to a new name under /repos (its commits would be lost)`);
    }
    await this.cp(src, dest, { recursive: true });
    await this.rm(src, { recursive: true });
  }
  async holdsGit(dir: string): Promise<boolean> {
    for (const n of await this.pfs.readdir(dir)) if (n === ".git" || ((await this.isDir(`${dir}/${n}`)) && (await this.holdsGit(`${dir}/${n}`)))) return true;
    return false;
  }
  async realpath(path: string) {
    const at = this.at(path);
    if (at.kind === "tmp") return this.tmp.realpath(at.p);
    await this.stat(path);
    return at.p;
  }
  async utimes(path: string, atime: Date, mtime: Date) {
    const at = this.at(path);
    if (at.kind === "tmp") return this.tmp.utimes(at.p, atime, mtime);
  }
  async chmod() {}
  // Directory links only (ln -s DIR LINK), followed by every path through at().
  async symlink(target: string, path: string) {
    const link = normalize(path);
    const to = resolve(link.slice(0, link.lastIndexOf("/")) || "/", target);
    if (!(await this.stat(to).catch(() => null))?.isDirectory) throw err("ENOTSUP", "symlink", path);
    if (await this.exists(link)) throw err("EEXIST", "symlink", path);
    this.links.set(link, followLinks(to, this.links));
  }
  async link(_e: string, path: string) {
    throw err("ENOTSUP", "link", path);
  }
  async readlink(path: string) {
    const t = this.links.get(normalize(path));
    if (!t) throw err("EINVAL", "readlink", path);
    return t;
  }

  note(p: string) {
    if (!this.index.includes(p)) this.index.push(p);
  }
}
