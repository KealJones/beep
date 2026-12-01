/**
 * node's fs. The program runs in a Worker and the files live in the page, so:
 * - Async calls (fs/promises, callbacks) are messages: the shim posts {op, args}, the page answers with fsCall on the
 *   shell's files. They reach every file.
 * - Sync calls (readFileSync and friends) can't wait for an answer, so they run on a copy of the files taken when node
 *   starts (snapshot): the folder node ran in, the script's folder and /tmp, plus every file it imports. Their changes
 *   go to the page as they happen and land on the shell's files, in order, before node returns.
 * node can read and write anywhere in the shell's files, like any other command.
 */

/** The parts of the shell's file system (WorkspaceFs) node's fs needs. */
export interface FsLike {
  readFile(p: string): Promise<string>;
  readFileBuffer(p: string): Promise<Uint8Array>;
  writeFile(p: string, data: string | Uint8Array): Promise<void>;
  appendFile(p: string, data: string | Uint8Array): Promise<void>;
  exists(p: string): Promise<boolean>;
  stat(p: string): Promise<{ isFile: boolean; isDirectory: boolean; isSymbolicLink?: boolean; size: number; mode: number; mtime: Date }>;
  mkdir(p: string, o?: { recursive?: boolean }): Promise<void>;
  readdir(p: string): Promise<string[]>;
  rm(p: string, o?: { recursive?: boolean; force?: boolean }): Promise<void>;
  cp(src: string, dest: string, o?: { recursive?: boolean }): Promise<void>;
  mv(src: string, dest: string): Promise<void>;
  realpath(p: string): Promise<string>;
}

export function norm(base: string, p: string) {
  const out: string[] = [];
  for (const part of (p.startsWith("/") ? p : `${base}/${p}`).split("/")) {
    if (part === "..") out.pop();
    else if (part && part !== ".") out.push(part);
  }
  return "/" + out.join("/");
}

const fsError = (code: string, syscall: string, path: string, why = "") =>
  Object.assign(new Error(`${code}: ${why || code.toLowerCase()}, ${syscall} '${path}'`), { code, syscall, path });

/** Answers one fs request from the shim, on any of the shell's files. Errors come back with a Node-style code (ENOENT, …). */
export async function fsCall(fs: FsLike, cwd: string, op: string, args: unknown[]): Promise<unknown> {
  const path = (i: number) => norm(cwd, String(args[i] ?? ""));
  const opts = (args[1] ?? {}) as Record<string, unknown>;
  try {
    switch (op) {
      case "readFile": return await fs.readFile(path(0));
      case "readFileBuffer": return await fs.readFileBuffer(path(0));
      case "writeFile": return await fs.writeFile(path(0), args[1] as string | Uint8Array);
      case "appendFile": return await fs.appendFile(path(0), args[1] as string | Uint8Array);
      case "exists": return await fs.exists(path(0));
      case "stat": {
        const s = await fs.stat(path(0));
        return { isFile: s.isFile, isDirectory: s.isDirectory, isSymbolicLink: Boolean(s.isSymbolicLink), size: s.size, mode: s.mode, mtimeMs: +s.mtime };
      }
      case "readdir": {
        const dir = path(0);
        const names = await fs.readdir(dir);
        if (!opts.withFileTypes) return names;
        return Promise.all(names.map(async (name) => {
          const s = await fs.stat(norm(dir, name)).catch(() => null);
          return { name, isFile: Boolean(s?.isFile), isDirectory: Boolean(s?.isDirectory) };
        }));
      }
      case "mkdir": return await fs.mkdir(path(0), { recursive: Boolean(opts.recursive) });
      case "rm": return await fs.rm(path(0), { recursive: Boolean(opts.recursive), force: Boolean(opts.force) });
      case "mv": return await fs.mv(path(0), path(1));
      case "cp": return await fs.cp(path(0), path(1), { recursive: Boolean((args[2] as Record<string, unknown> | undefined)?.recursive) });
      case "realpath": return await fs.realpath(path(0));
    }
  } catch (e) {
    // Some file systems only say the code in the message ("ENOENT: no such file…"); Node code checks e.code.
    const code = (e as { code?: string }).code ?? /^(E[A-Z]+)\b/.exec(String((e as Error)?.message ?? ""))?.[1];
    throw code ? fsError(code, op, path(0)) : e;
  }
  throw fsError("ENOSYS", op, path(0), "not supported here");
}

// ── The snapshot sync calls read ─────────────────────────────────────────

/** A folder (`names` left out when it wasn't listed) or a file (`data` left out when it wasn't read). */
export type SnapEntry =
  | { dir: true; names?: string[]; mode: number; mtimeMs: number }
  | { dir?: false; size: number; mode: number; mtimeMs: number; data?: Uint8Array };
export type Snapshot = { cwd: string; roots: string[]; entries: Record<string, SnapEntry>; cut: boolean };

/** How much a snapshot takes: entries (files and folders), bytes in all, and the biggest file read. */
export const SNAP_LIMITS = { entries: 2000, bytes: 16 << 20, file: 4 << 20 };

/** Folders a snapshot keeps without copying what's in them. */
export const SKIP_DIRS = new Set([".git", "node_modules"]);

const inside = (p: string, dir: string) => dir === "/" || p === dir || p.startsWith(dir + "/");

/**
 * Copies what node's sync calls can see: every folder in `roots` (breadth first, so a big tree keeps its top levels),
 * their parent folders, and `extra` files (what the program imports). Past the limits a folder is kept unlisted and a
 * file unread, so a sync call on them says so instead of pretending they're missing.
 */
export async function snapshot(fs: FsLike, cwd: string, roots: string[], extra: Record<string, string> = {}, limits = SNAP_LIMITS): Promise<Snapshot> {
  const tops = [...new Set(roots.map((r) => norm("/", r)))].filter((r, _, all) => !all.some((o) => o !== r && inside(r, o)));
  const entries: Record<string, SnapEntry> = {};
  let count = 0;
  let bytes = 0;
  let cut = false;
  const statOf = (p: string) => fs.stat(p).catch(() => null);
  const queue: string[] = [];
  for (const r of tops) {
    const s = await statOf(r);
    if (s?.isDirectory) {
      entries[r] = { dir: true, mode: s.mode, mtimeMs: +s.mtime };
      queue.push(r);
    }
    // Parent folders are there so statSync("/home") works; they aren't listed.
    for (let d = r; d !== "/"; ) {
      d = d.slice(0, d.lastIndexOf("/")) || "/";
      entries[d] ??= { dir: true, mode: 0o755, mtimeMs: Date.now() };
    }
  }
  while (queue.length) {
    const dir = queue.shift()!;
    if (count >= limits.entries) {
      cut = true;
      continue;
    }
    const names = await fs.readdir(dir).catch(() => null);
    if (!names) continue;
    (entries[dir] as { names?: string[] }).names = names;
    const kids = await Promise.all(names.map(async (name) => ({ p: norm(dir, name), s: await statOf(norm(dir, name)) })));
    for (const { p, s } of kids) {
      if (!s || entries[p]) continue;
      count++;
      if (s.isDirectory) {
        entries[p] = { dir: true, mode: s.mode, mtimeMs: +s.mtime };
        // .git and node_modules stay unlisted: big, and node_modules comes from the CDN (toolchain/cdnfs.ts).
        if (!SKIP_DIRS.has(p.slice(p.lastIndexOf("/") + 1))) queue.push(p);
        continue;
      }
      const room = count <= limits.entries && s.size <= limits.file && bytes + s.size <= limits.bytes;
      const data = room ? await fs.readFileBuffer(p).catch(() => undefined) : undefined;
      if (!data) cut = true;
      bytes += data?.length ?? 0;
      entries[p] = { size: s.size, mode: s.mode, mtimeMs: +s.mtime, ...(data ? { data } : {}) };
    }
  }
  for (const [p, text] of Object.entries(extra))
    if (!entries[p] || (!entries[p]!.dir && !(entries[p] as { data?: Uint8Array }).data)) {
      const data = new TextEncoder().encode(text);
      entries[p] = { size: data.length, mode: 0o644, mtimeMs: Date.now(), data };
    }
  return { cwd, roots: tops, entries, cut };
}

// ── The shim the program imports ──────────────────────────────────────────

/**
 * The fs module's source. It runs in the Worker and talks to it through three globals the Worker sets up (runner.ts):
 * __beep_fs(op, args) asks the page and resolves with the answer, __beep_fsSync(op, args) tells the page about a sync
 * change, and __beep_snap is the snapshot. With `esm` (esm.sh's node:fs URL) it also fills in esm.sh's own fs object, so
 * packages from esm.sh that use fs get this one, and passes through whatever this one doesn't have.
 */
export function fsShim(esm?: string): string {
  return `${esm ? `import * as theirs from ${JSON.stringify(esm)};\nexport * from ${JSON.stringify(esm)};\n` : ""}${CORE}
${esm ? "if (theirs.default && typeof theirs.default === 'object') { const p = theirs.default.promises; Object.assign(theirs.default, fs, { promises: p ?? fsp }); if (p) Object.assign(p, fsp); }" : ""}
export const { ${[...ASYNC, ...SYNC, "promises", "constants", "exists"].join(", ")} } = fs;
export default fs;`;
}

/** node:fs/promises: the promises half of the fs shim at `fsUrl`. */
export function fsPromisesShim(fsUrl: string, esm?: string): string {
  return `import fs from ${JSON.stringify(fsUrl)};
${esm ? `export * from ${JSON.stringify(esm)};\n` : ""}export const { ${ASYNC.join(", ")} } = fs.promises;
export default fs.promises;`;
}

const ASYNC = ["readFile", "writeFile", "appendFile", "readdir", "stat", "lstat", "access", "mkdir", "mkdtemp", "rm", "rmdir", "unlink", "rename", "copyFile", "cp", "realpath", "utimes", "chmod", "readlink", "symlink"];
const SYNC = ["readlinkSync", "symlinkSync", "readFileSync", "writeFileSync", "appendFileSync", "existsSync", "readdirSync", "statSync", "lstatSync", "accessSync", "mkdirSync", "mkdtempSync", "rmSync", "rmdirSync", "unlinkSync", "renameSync", "copyFileSync", "cpSync", "realpathSync", "utimesSync", "chmodSync", "openSync", "readSync", "writeSync", "closeSync", "fstatSync"];

// The shim's own code. The snapshot (mem) is shared by every copy of the shim in the Worker.
const CORE = `
const call = (op, ...args) => globalThis.__beep_fs(op, args);
const tell = (op, ...args) => globalThis.__beep_fsSync && globalThis.__beep_fsSync(op, args);
const B = globalThis.Buffer ?? (await import("https://esm.sh/node/buffer.mjs")).Buffer;
const snap = globalThis.__beep_snap ?? { cwd: "/", roots: [], entries: {}, cut: false };
const mem = globalThis.__beep_mem ??= new Map(Object.entries(snap.entries));
const norm = (p) => { const out = []; for (const part of (p.startsWith("/") ? p : snap.cwd + "/" + p).split("/")) { if (part === "..") out.pop(); else if (part && part !== ".") out.push(part); } return "/" + out.join("/"); };
const P = (p) => norm(p instanceof URL ? decodeURIComponent(p.pathname) : B.isBuffer(p) ? p.toString() : String(p));
const dirOf = (p) => p.slice(0, p.lastIndexOf("/")) || "/";
const baseOf = (p) => p.slice(p.lastIndexOf("/") + 1);
const enc = (o) => (typeof o === "string" ? o : o && o.encoding) || null;
const bytesOf = (d, o) => { const e = enc(o); if (typeof d === "string") return new Uint8Array(B.from(d, e && e !== "buffer" ? e : "utf8")); if (d instanceof Uint8Array) return new Uint8Array(d); if (ArrayBuffer.isView(d)) return new Uint8Array(d.buffer.slice(d.byteOffset, d.byteOffset + d.byteLength)); return new Uint8Array(B.from(String(d))); };
const out = (data, o) => { const e = enc(o); return e && e !== "buffer" ? B.from(data).toString(e) : B.from(data); };
const fail = (code, syscall, path, why) => Object.assign(new Error(code + ": " + why + ", " + syscall + " '" + path + "'"), { code, errno: -2, syscall, path });
// node_modules comes from the CDN (toolchain/cdnfs.ts) when the run has a project: entries made on first use.
const cdn = globalThis.__beep_cdn ?? null;
const fromCdn = (p) => {
  const to = cdn.redirect(p);
  if (to) return mem.get(to) ?? null;
  const s = cdn.statSync(p);
  if (!s) return null;
  const e = s.dir
    ? { dir: true, mode: 0o755, mtimeMs: 0, get names() { return cdn.readdirSync(p) ?? []; }, set names(v) {} }
    : { size: s.size, mode: 0o644, mtimeMs: 0, get data() { return cdn.readFileSync(p) ?? undefined; }, set data(v) { Object.defineProperty(this, "data", { value: v, writable: true }); } };
  mem.set(p, e);
  return e;
};
const look = (p) => {
  const e = mem.get(p);
  if (cdn && (!e || (e.dir ? !e.names : !("data" in e))) && cdn.covers(p)) return fromCdn(p) ?? e;
  return e;
};
const viaCdn = (p) => Boolean(cdn && cdn.covers(p) && look(p));
const where = "sync fs sees a copy of " + (snap.roots.join(", ") || "nothing") + " taken when node started" + (snap.cut ? " (cut short: too many files)" : "") + "; fs.promises reaches every file";
// The entry at p, or an ENOENT. A path the snapshot can't vouch for gets the same ENOENT, saying why.
const get = (p, syscall) => {
  const e = look(p);
  if (e) return e;
  const parent = mem.get(dirOf(p));
  throw fail("ENOENT", syscall, p, parent && parent.names ? "no such file or directory" : "no such file or directory (" + where + ")");
};
const fileData = (p, syscall) => {
  const e = get(p, syscall);
  if (e.dir) throw fail("EISDIR", syscall, p, "illegal operation on a directory");
  if (!e.data) throw fail("EFBIG", syscall, p, "not copied for sync reads (" + where + ")");
  return e.data;
};
const listed = (p, syscall) => {
  const e = get(p, syscall);
  if (!e.dir) throw fail("ENOTDIR", syscall, p, "not a directory");
  if (!e.names) throw fail("EFBIG", syscall, p, "not copied for sync reads (" + where + ")");
  return e.names;
};
const addName = (p) => { const d = mem.get(dirOf(p)); if (d && d.names && !d.names.includes(baseOf(p))) d.names.push(baseOf(p)); };
const dropName = (p) => { const d = mem.get(dirOf(p)); if (d && d.names) d.names = d.names.filter((n) => n !== baseOf(p)); };
// Whether p is surely missing: its nearest ancestor in the copy was listed in full and doesn't have it.
const missing = (p) => { if (mem.get(p)) return false; let d = p; do { d = dirOf(d); } while (!mem.get(d) && d !== "/"); return Boolean(mem.get(d)?.names); };
const under = (p) => [...mem.keys()].filter((k) => k === p || k.startsWith(p + "/"));
// Changes to the copy. Sync calls check and then tell the page; async ones only mirror what the page already did.
const m = {
  write(p, data) {
    const d = mem.get(dirOf(p));
    if (d && !d.dir) throw fail("ENOTDIR", "open", p, "not a directory");
    if (!d && missing(dirOf(p))) throw fail("ENOENT", "open", p, "no such file or directory");
    const e = mem.get(p);
    if (e && e.dir) throw fail("EISDIR", "open", p, "illegal operation on a directory");
    mem.set(p, { size: data.length, mode: 0o644, mtimeMs: Date.now(), data });
    addName(p);
  },
  mkdir(p, recursive) {
    const e = mem.get(p);
    if (e) { if (recursive && e.dir) return undefined; throw fail("EEXIST", "mkdir", p, "file already exists"); }
    if (!recursive && missing(dirOf(p))) throw fail("ENOENT", "mkdir", p, "no such file or directory");
    let first;
    for (let d = p, chain = []; ; d = dirOf(d)) {
      if (mem.get(d) || d === "/") { for (const c of chain.reverse()) { mem.set(c, { dir: true, names: [], mode: 0o755, mtimeMs: Date.now() }); addName(c); first ??= c; } break; }
      chain.push(d);
    }
    return recursive ? first : undefined;
  },
  rm(p, o, syscall) {
    const e = mem.get(p);
    if (!e) { if (o.force) return false; get(p, syscall); }
    if (e.dir && !o.recursive && (e.names || []).length) throw fail("ENOTEMPTY", syscall, p, "directory not empty");
    for (const k of under(p)) mem.delete(k);
    dropName(p);
    return true;
  },
  copy(a, b) {
    const src = under(a);
    if (!src.length) get(a, "copyfile");
    for (const k of src) { const e = mem.get(k); mem.set(b + k.slice(a.length), e.dir ? { ...e, names: e.names && [...e.names] } : { ...e, data: e.data && new Uint8Array(e.data) }); }
    addName(b);
  },
};
const stats = (s) => {
  const t = new Date(s.mtimeMs);
  return { dev: 0, ino: 0, nlink: 1, uid: 0, gid: 0, rdev: 0, blksize: 4096, blocks: Math.ceil((s.size || 0) / 512), size: s.size || 0, mode: (s.isDirectory ? 0o40000 : 0o100000) | (s.mode & 0o777),
    atimeMs: s.mtimeMs, mtimeMs: s.mtimeMs, ctimeMs: s.mtimeMs, birthtimeMs: s.mtimeMs, atime: t, mtime: t, ctime: t, birthtime: t,
    isFile: () => !s.isDirectory, isDirectory: () => Boolean(s.isDirectory), isSymbolicLink: () => false,
    isFIFO: () => false, isSocket: () => false, isBlockDevice: () => false, isCharacterDevice: () => false };
};
const memStat = (e) => stats({ isDirectory: Boolean(e.dir), size: e.dir ? 0 : e.size, mode: e.mode, mtimeMs: e.mtimeMs });
const dirent = (name, isDir, parentPath) => ({ name, parentPath, path: parentPath, isFile: () => !isDir, isDirectory: () => isDir, isSymbolicLink: () => false, isFIFO: () => false, isSocket: () => false, isBlockDevice: () => false, isCharacterDevice: () => false });
const nameOf = (prefix) => prefix + Math.random().toString(36).slice(2, 8);
const nope = (k) => () => { throw Object.assign(new Error("fs." + k + " isn't available here (no file descriptors); use readFileSync/writeFileSync or fs.promises"), { code: "ENOSYS" }); };

const fsp = {
  async readFile(p, o) { if (viaCdn(P(p))) return out(fileData(P(p), "open"), o); return out(await call("readFileBuffer", P(p)), o); },
  async writeFile(p, d, o) { const data = bytesOf(d, o); await call("writeFile", P(p), data); try { m.write(P(p), data); } catch {} },
  async appendFile(p, d, o) {
    const data = bytesOf(d, o); await call("appendFile", P(p), data);
    const e = mem.get(P(p));
    if (e && e.data) { const all = new Uint8Array(e.data.length + data.length); all.set(e.data); all.set(data, e.data.length); e.data = all; e.size = all.length; }
    else if (!e) { try { m.write(P(p), data); } catch {} }
  },
  async readdir(p, o) {
    if (viaCdn(P(p))) return sync.readdirSync(p, o);
    const withTypes = Boolean(o && o.withFileTypes);
    const r = await call("readdir", P(p), { withFileTypes: withTypes });
    return withTypes ? r.map((d) => dirent(d.name, d.isDirectory, P(p))) : r;
  },
  stat: async (p) => (viaCdn(P(p)) ? sync.statSync(p) : stats(await call("stat", P(p)))),
  lstat: async (p) => (viaCdn(P(p)) ? sync.statSync(p) : stats(await call("stat", P(p)))),
  async access(p) { if (viaCdn(P(p))) return; await call("stat", P(p)); },
  async mkdir(p, o) { const r = Boolean(o && (o === true || o.recursive)); await call("mkdir", P(p), { recursive: r }); try { return m.mkdir(P(p), true); } catch {} },
  async mkdtemp(prefix) { const p = P(nameOf(prefix)); await call("mkdir", p, {}); try { m.mkdir(p, true); } catch {} return p; },
  async rm(p, o) { const r = { recursive: Boolean(o && o.recursive), force: Boolean(o && o.force) }; await call("rm", P(p), r); try { m.rm(P(p), { ...r, force: true }, "rm"); } catch {} },
  async rmdir(p, o) { await call("rm", P(p), { recursive: Boolean(o && o.recursive) }); try { m.rm(P(p), { recursive: true, force: true }, "rmdir"); } catch {} },
  async unlink(p) { await call("rm", P(p), {}); try { m.rm(P(p), { force: true }, "unlink"); } catch {} },
  async rename(a, b) { await call("mv", P(a), P(b)); try { m.rm(P(b), { recursive: true, force: true }, "rename"); m.copy(P(a), P(b)); m.rm(P(a), { recursive: true, force: true }, "rename"); } catch {} },
  async copyFile(a, b) { await call("cp", P(a), P(b), {}); try { m.copy(P(a), P(b)); } catch {} },
  async cp(a, b, o) { await call("cp", P(a), P(b), { recursive: Boolean(o && o.recursive) }); try { m.copy(P(a), P(b)); } catch {} },
  realpath: (p) => call("realpath", P(p)),
  async utimes() {},
  async chmod() {},
  // No symlinks on the shell's disk: readlink says a path isn't one, like Node does for a regular file.
  async readlink(p) { await call("stat", P(p)); throw fail("EINVAL", "readlink", P(p), "invalid argument"); },
  async symlink(t, p) { throw fail("ENOSYS", "symlink", P(p), "symlinks aren't supported on the shell's disk"); },
};
fsp.constants = { F_OK: 0, R_OK: 4, W_OK: 2, X_OK: 1, O_RDONLY: 0, O_WRONLY: 1, O_RDWR: 2, O_CREAT: 64, O_EXCL: 128, O_TRUNC: 512, O_APPEND: 1024 };

const sync = {
  readFileSync: (p, o) => out(fileData(P(p), "open"), o),
  writeFileSync(p, d, o) { const data = bytesOf(d, o); m.write(P(p), data); tell("writeFile", P(p), data); },
  appendFileSync(p, d, o) {
    const add = bytesOf(d, o);
    const e = mem.get(P(p));
    const before = e ? fileData(P(p), "open") : new Uint8Array();
    const all = new Uint8Array(before.length + add.length); all.set(before); all.set(add, before.length);
    m.write(P(p), all); tell("writeFile", P(p), all);
  },
  existsSync(p) { try { return Boolean(get(P(p), "access")); } catch { return false; } },
  statSync(p, o) { try { return memStat(get(P(p), "stat")); } catch (e) { if (o && o.throwIfNoEntry === false && e.code === "ENOENT") return undefined; throw e; } },
  lstatSync: (p, o) => sync.statSync(p, o),
  accessSync(p) { get(P(p), "access"); },
  readdirSync(p, o) {
    const dir = P(p);
    const names = [...listed(dir, "scandir")].sort();
    if (!(o && o.withFileTypes)) return o && enc(o) === "buffer" ? names.map((n) => B.from(n)) : names;
    return names.map((n) => dirent(n, Boolean(look(dir === "/" ? "/" + n : dir + "/" + n)?.dir), dir));
  },
  mkdirSync(p, o) { const r = Boolean(o && (o === true || o.recursive)); const first = m.mkdir(P(p), r); tell("mkdir", P(p), { recursive: true }); return first; },
  mkdtempSync(prefix) { const p = P(nameOf(prefix)); m.mkdir(p, false); tell("mkdir", p, { recursive: true }); return p; },
  rmSync(p, o) { const r = { recursive: Boolean(o && o.recursive), force: Boolean(o && o.force) }; const e = mem.get(P(p)); if (e && e.dir && !r.recursive) throw fail("ERR_FS_EISDIR", "rm", P(p), "is a directory"); if (m.rm(P(p), r, "rm")) tell("rm", P(p), { recursive: true, force: true }); },
  rmdirSync(p, o) { const e = get(P(p), "rmdir"); if (!e.dir) throw fail("ENOTDIR", "rmdir", P(p), "not a directory"); m.rm(P(p), { recursive: Boolean(o && o.recursive) }, "rmdir"); tell("rm", P(p), { recursive: true, force: true }); },
  unlinkSync(p) { const e = get(P(p), "unlink"); if (e.dir) throw fail("EISDIR", "unlink", P(p), "illegal operation on a directory"); m.rm(P(p), {}, "unlink"); tell("rm", P(p), { force: true }); },
  renameSync(a, b) { get(P(a), "rename"); m.rm(P(b), { recursive: true, force: true }, "rename"); m.copy(P(a), P(b)); m.rm(P(a), { recursive: true, force: true }, "rename"); tell("mv", P(a), P(b)); },
  copyFileSync(a, b) { fileData(P(a), "copyfile"); m.copy(P(a), P(b)); tell("cp", P(a), P(b), {}); },
  cpSync(a, b, o) { const e = get(P(a), "cp"); if (e.dir && !(o && o.recursive)) throw fail("ERR_FS_EISDIR", "cp", P(a), "is a directory (use recursive)"); m.copy(P(a), P(b)); tell("cp", P(a), P(b), { recursive: true }); },
  realpathSync: (p) => (get(P(p), "realpath"), (cdn && cdn.redirect(P(p))) || P(p)),
  utimesSync: (p) => void get(P(p), "utime"),
  chmodSync: (p) => void get(P(p), "chmod"),
  readlinkSync(p) { get(P(p), "readlink"); throw fail("EINVAL", "readlink", P(p), "invalid argument"); },
  symlinkSync(t, p) { throw fail("ENOSYS", "symlink", P(p), "symlinks aren't supported on the shell's disk"); },
};
sync.realpathSync.native = sync.realpathSync;
for (const k of ["openSync", "readSync", "writeSync", "closeSync", "fstatSync"]) sync[k] = nope(k);

const back = (f) => (...a) => { const cb = typeof a[a.length - 1] === "function" ? a.pop() : null; const p = f(...a); if (cb) p.then((v) => cb(null, v), (e) => cb(e)); else p.catch(() => {}); };
const fs = { ...sync, promises: fsp, constants: fsp.constants, F_OK: 0, R_OK: 4, W_OK: 2, X_OK: 1 };
for (const k of ${JSON.stringify(ASYNC)}) fs[k] = back(fsp[k]);
fs.exists = (p, cb) => { call("exists", P(p)).then((v) => cb(v), () => cb(false)); };
`;

/** Specifiers the shim answers, and which module each gets. */
export const FS_SPECS: Record<string, "fs" | "fs/promises"> = { fs: "fs", "node:fs": "fs", "fs/promises": "fs/promises", "node:fs/promises": "fs/promises" };
