/**
 * esbuild's own command line, from esbuild-wasm (the same Go program as the native esbuild, built for WebAssembly), the
 * way esbuild-wasm's bin runs it in Node: Go's wasm runtime with globalThis.fs as Node's callback fs. That fs here
 * is goFs: file descriptors over the shell's files and node_modules from the CDN (ToolFs), so esbuild's real
 * resolver, tsconfig handling, output and messages run unchanged. Workspace links look like the symlinks npm makes.
 */

import { absPath, type ToolFs } from "./tsc.ts";

type Cb = (err: Error | null, ...r: unknown[]) => void;
type Fd = { path: string; data: Uint8Array; pos: number; dir: boolean; write: boolean; dirty: boolean };

/** Writes and folders made, sent to the shell's files (sync node:fs: it updates the run's copy and tells the page). */
export interface Writes {
  writeFileSync(p: string, d: Uint8Array): void;
  mkdirSync(p: string, o?: { recursive?: boolean }): unknown;
  unlinkSync(p: string): void;
  rmdirSync(p: string): void;
  renameSync(a: string, b: string): void;
}

// Node's open flags on Linux, which Go reads from fs.constants.
const C = { O_RDONLY: 0, O_WRONLY: 1, O_RDWR: 2, O_CREAT: 64, O_EXCL: 128, O_TRUNC: 512, O_APPEND: 1024, O_DIRECTORY: 65536 };

const err = (code: string, syscall: string, p: string) => Object.assign(new Error(`${code}: ${syscall} '${p}'`), { code, syscall, path: p });

export function goFs(files: ToolFs, writes: Writes, out: { stdout(b: Uint8Array): void; stderr(b: Uint8Array): void }, cwd = "/") {
  const abs = (p: string) => absPath(cwd, p);
  const fds = new Map<number, Fd>();
  let next = 3;
  const stats = (mode: number, size: number, mtime = 0) => ({
    dev: 1, ino: 0, mode, nlink: 1, uid: 0, gid: 0, rdev: 0, size, blksize: 4096, blocks: Math.ceil(size / 512),
    atimeMs: mtime, mtimeMs: mtime, ctimeMs: mtime, birthtimeMs: mtime,
    isDirectory: () => (mode & 0o170000) === 0o40000, isFile: () => (mode & 0o170000) === 0o100000, isSymbolicLink: () => (mode & 0o170000) === 0o120000,
  });
  const statOf = (p: string, syscall: string, follow: boolean) => {
    if (!follow && files.link(p)) return stats(0o120777, 0);
    const s = files.stat(p);
    if (!s) throw err("ENOENT", syscall, p);
    return s.dir ? stats(0o40755, 0, s.mtime?.getTime() ?? 0) : stats(0o100644, s.size, s.mtime?.getTime() ?? 0);
  };
  const call = (cb: Cb, f: () => unknown) => {
    let r: unknown;
    try {
      r = f();
    } catch (e) {
      queueMicrotask(() => cb(e as Error));
      return;
    }
    queueMicrotask(() => cb(null, r));
  };
  const fdOf = (fd: number, syscall: string) => {
    const f = fds.get(fd);
    if (!f) throw err("EBADF", syscall, String(fd));
    return f;
  };
  const flush = (f: Fd) => {
    if (f.write && f.dirty) writes.writeFileSync(f.path, f.data);
    f.dirty = false;
  };
  const grow = (f: Fd, end: number) => {
    if (end <= f.data.length) return;
    const d = new Uint8Array(end);
    d.set(f.data);
    f.data = d;
  };
  const api = {
    constants: C,
    open: (p: string, flags: number, _mode: number, cb: Cb) =>
      call(cb, () => {
        const s = files.stat(p);
        const write = (flags & 3) !== 0;
        if (s && flags & C.O_CREAT && flags & C.O_EXCL) throw err("EEXIST", "open", p);
        if (!s && !(flags & C.O_CREAT)) throw err("ENOENT", "open", p);
        if (s?.dir && write) throw err("EISDIR", "open", p);
        if (!s?.dir && flags & C.O_DIRECTORY) throw err("ENOTDIR", "open", p);
        const data = s && !s.dir && !(flags & C.O_TRUNC) ? (files.bytes(p) ?? new Uint8Array()) : new Uint8Array();
        const f: Fd = { path: p, data, pos: flags & C.O_APPEND ? data.length : 0, dir: Boolean(s?.dir), write, dirty: !s || Boolean(flags & C.O_TRUNC) };
        const fd = next++;
        fds.set(fd, f);
        if (write && !s) flush(f);
        return fd;
      }),
    close: (fd: number, cb: Cb) =>
      call(cb, () => {
        flush(fdOf(fd, "close"));
        fds.delete(fd);
      }),
    fstat: (fd: number, cb: Cb) =>
      call(cb, () => {
        if (fd <= 2) return stats(0o20666, 0);
        const f = fdOf(fd, "fstat");
        return f.dir ? stats(0o40755, 0) : stats(0o100644, f.data.length);
      }),
    read: (fd: number, buf: Uint8Array, off: number, len: number, pos: number | null, cb: Cb) =>
      call(cb, () => {
        if (fd === 0) return 0;
        const f = fdOf(fd, "read");
        if (f.dir) throw err("EISDIR", "read", f.path);
        const at = pos ?? f.pos;
        const n = Math.max(0, Math.min(len, f.data.length - at));
        buf.set(f.data.subarray(at, at + n), off);
        if (pos === null || pos === undefined) f.pos += n;
        return n;
      }),
    write: (fd: number, buf: Uint8Array, off: number, len: number, pos: number | null, cb: Cb) =>
      call(cb, () => {
        const chunk = buf.slice(off, off + len);
        if (fd === 1 || fd === 2) {
          (fd === 1 ? out.stdout : out.stderr)(chunk);
          return len;
        }
        const f = fdOf(fd, "write");
        const at = pos ?? f.pos;
        grow(f, at + len);
        f.data.set(chunk, at);
        if (pos === null || pos === undefined) f.pos = at + len;
        f.dirty = true;
        return len;
      }),
    writeSync(fd: number, buf: Uint8Array) {
      if (fd === 1 || fd === 2) (fd === 1 ? out.stdout : out.stderr)(buf.slice());
      return buf.length;
    },
    fsync: (fd: number, cb: Cb) => call(cb, () => flush(fdOf(fd, "fsync"))),
    ftruncate: (fd: number, len: number, cb: Cb) =>
      call(cb, () => {
        const f = fdOf(fd, "ftruncate");
        grow(f, len);
        f.data = f.data.slice(0, len);
        f.dirty = true;
      }),
    stat: (p: string, cb: Cb) => call(cb, () => statOf(p, "stat", true)),
    lstat: (p: string, cb: Cb) => call(cb, () => statOf(p, "lstat", false)),
    readdir: (p: string, cb: Cb) =>
      call(cb, () => {
        const s = files.stat(p);
        if (!s) throw err("ENOENT", "scandir", p);
        if (!s.dir) throw err("ENOTDIR", "scandir", p);
        return files.list(p);
      }),
    readlink: (p: string, cb: Cb) =>
      call(cb, () => {
        const to = files.link(p);
        if (!to) throw err(files.stat(p) ? "EINVAL" : "ENOENT", "readlink", p);
        // npm's links are relative: node_modules/@w/lib → ../../packages/lib.
        const from = p.split("/").slice(1, -1);
        const parts = to.split("/").slice(1);
        let i = 0;
        while (i < from.length && from[i] === parts[i]) i++;
        return [...from.slice(i).map(() => ".."), ...parts.slice(i)].join("/") || ".";
      }),
    mkdir: (p: string, _perm: number, cb: Cb) =>
      call(cb, () => {
        if (files.stat(p)) throw err("EEXIST", "mkdir", p);
        writes.mkdirSync(p);
      }),
    unlink: (p: string, cb: Cb) => call(cb, () => writes.unlinkSync(p)),
    rmdir: (p: string, cb: Cb) => call(cb, () => writes.rmdirSync(p)),
    rename: (a: string, b: string, cb: Cb) => call(cb, () => writes.renameSync(a, b)),
    chmod: (_p: string, _m: number, cb: Cb) => call(cb, () => undefined),
    fchmod: (_fd: number, _m: number, cb: Cb) => call(cb, () => undefined),
    utimes: (_p: string, _a: number, _m: number, cb: Cb) => call(cb, () => undefined),
    symlink: (_t: string, p: string, cb: Cb) => call(cb, () => { throw err("ENOSYS", "symlink", p); }),
    link: (_t: string, p: string, cb: Cb) => call(cb, () => { throw err("ENOSYS", "link", p); }),
    truncate: (p: string, _l: number, cb: Cb) => call(cb, () => { throw err("ENOSYS", "truncate", p); }),
    chown: (_p: string, _u: number, _g: number, cb: Cb) => call(cb, () => undefined),
    fchown: (_fd: number, _u: number, _g: number, cb: Cb) => call(cb, () => undefined),
    lchown: (_p: string, _u: number, _g: number, cb: Cb) => call(cb, () => undefined),
  };
  // Paths as Go gives them ("." for its working folder), against cwd like Node's fs.
  for (const k of ["open", "stat", "lstat", "readdir", "readlink", "mkdir", "unlink", "rmdir", "chmod", "utimes", "truncate", "chown", "lchown"] as const) {
    const f = api[k] as (...a: unknown[]) => void;
    (api as Record<string, unknown>)[k] = (p: string, ...rest: unknown[]) => f(abs(p), ...rest);
  }
  const rename = api.rename;
  api.rename = (a: string, b: string, cb: Cb) => rename(abs(a), abs(b), cb);
  return api;
}

/** What runEsbuild needs from the run: esbuild-wasm's files, the shell's files, and where output goes. */
export type EsbuildRun = {
  /** esbuild-wasm's wasm_exec.js text and esbuild.wasm bytes (version from the lockfile, else latest). */
  wasmExec: string;
  wasm: Uint8Array;
  args: string[];
  cwd: string;
  env?: Record<string, string>;
  files: ToolFs;
  writes: Writes;
  out: { stdout(b: Uint8Array): void; stderr(b: Uint8Array): void };
};

/** Runs esbuild's command line to its end; resolves with its exit code. */
export async function runEsbuild(o: EsbuildRun): Promise<number> {
  const g = globalThis as unknown as Record<string, unknown>;
  const saved = { fs: g.fs, process: g.process, Go: g.Go };
  const base = (saved.process ?? {}) as object;
  const gfs = goFs(o.files, o.writes, o.out, o.cwd) as unknown as Record<string, unknown>;
  if (g.__beep_trace)
    for (const [k, f] of Object.entries(gfs)) if (typeof f === "function") gfs[k] = (...a: unknown[]) => (console.error("go fs", k, String(a[0]).slice(0, 120)), (f as Function)(...a));
  g.fs = gfs;
  const own = {
    getuid: () => -1, getgid: () => -1, geteuid: () => -1, getegid: () => -1, getgroups: () => [], pid: 1, ppid: 0,
    umask: () => 0o22, cwd: () => o.cwd, chdir: () => { throw err("ENOSYS", "chdir", ""); },
  };
  g.process = Object.create(base, Object.fromEntries(Object.entries(own).map(([k, value]) => [k, { value, writable: true, configurable: true }])));
  try {
    new Function(o.wasmExec)();
    const Go = g.Go as new () => { argv: string[]; env: Record<string, string>; exit: (c: number) => void; importObject: WebAssembly.Imports; run(i: WebAssembly.Instance): Promise<void> };
    const go = new Go();
    let code = 0;
    go.argv = ["esbuild", ...o.args];
    go.env = { ...(o.env ?? {}) };
    go.exit = (c) => void (code = c);
    const { instance } = (await WebAssembly.instantiate(o.wasm as BufferSource, go.importObject)) as unknown as WebAssembly.WebAssemblyInstantiatedSource;
    await go.run(instance);
    // Go's runtime leaves sleeps scheduled when it exits; they'd throw "Go program has already exited" later.
    for (const t of (go as unknown as { _scheduledTimeouts?: Map<number, unknown> })._scheduledTimeouts?.values() ?? []) clearTimeout(t as number);
    return code;
  } finally {
    Object.assign(g, saved);
  }
}
