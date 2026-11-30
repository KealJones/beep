/**
 * node's fs, async only. The program runs in a Worker and the files live in the page, so every fs call is a message:
 * the shim (FS_SHIM, loaded in place of esm.sh's throwing node:fs) posts {op, args}, the page answers with fsCall on the
 * shell's files. Sync calls (readFileSync and friends) can't wait for an answer, so they throw and say so.
 * Paths resolve against the folder node ran in; writes stay under that folder and /tmp.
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

function norm(base: string, p: string) {
  const out: string[] = [];
  for (const part of (p.startsWith("/") ? p : `${base}/${p}`).split("/")) {
    if (part === "..") out.pop();
    else if (part && part !== ".") out.push(part);
  }
  return "/" + out.join("/");
}

const fsError = (code: string, syscall: string, path: string, why = "") =>
  Object.assign(new Error(`${code}: ${why || code.toLowerCase()}, ${syscall} '${path}'`), { code, syscall, path });

/** Whether node, run in `cwd`, may change `path`: under `cwd` (not the root) or /tmp. */
export function writable(cwd: string, path: string) {
  const inside = (dir: string) => path === dir || path.startsWith(dir + "/");
  return inside("/tmp") || (cwd !== "/" && inside(cwd));
}

const WRITES: Record<string, number[]> = { writeFile: [0], appendFile: [0], mkdir: [0], rm: [0], mv: [0, 1], cp: [1] };

/** Answers one fs request from the shim. Errors come back with a Node-style code (ENOENT, EACCES, …). */
export async function fsCall(fs: FsLike, cwd: string, op: string, args: unknown[]): Promise<unknown> {
  const path = (i: number) => norm(cwd, String(args[i] ?? ""));
  for (const i of WRITES[op] ?? [])
    if (!writable(cwd, path(i))) throw fsError("EACCES", op, path(i), `node can only change files under ${cwd === "/" ? "" : cwd + " and "}/tmp`);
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
    const code = (e as { code?: string }).code;
    throw code ? fsError(code, op, path(0)) : e;
  }
  throw fsError("ENOSYS", op, path(0), "not supported here");
}

// The shim's own code. `call(op, args)` is globalThis.__beep_fs, set up by the Worker (tools.ts runJs).
const CORE = `
const call = (op, ...args) => globalThis.__beep_fs(op, args);
const B = globalThis.Buffer ?? (await import("https://esm.sh/node/buffer.mjs")).Buffer;
const P = (p) => (p instanceof URL ? decodeURIComponent(p.pathname) : String(p));
const enc = (o) => (typeof o === "string" ? o : o && o.encoding) || null;
const text = (d) => (typeof d === "string" ? d : d instanceof Uint8Array ? d : ArrayBuffer.isView(d) ? new Uint8Array(d.buffer, d.byteOffset, d.byteLength) : String(d));
const stats = (s) => ({ ...s, mtime: new Date(s.mtimeMs), isFile: () => s.isFile, isDirectory: () => s.isDirectory, isSymbolicLink: () => s.isSymbolicLink });
const dirent = (d) => ({ name: d.name, isFile: () => d.isFile, isDirectory: () => d.isDirectory, isSymbolicLink: () => false });
const promises = {
  async readFile(p, o) { const e = enc(o); return e ? B.from(await call("readFileBuffer", P(p))).toString(e) : B.from(await call("readFileBuffer", P(p))); },
  writeFile: (p, d) => call("writeFile", P(p), text(d)),
  appendFile: (p, d) => call("appendFile", P(p), text(d)),
  async readdir(p, o) { const r = await call("readdir", P(p), { withFileTypes: Boolean(o && o.withFileTypes) }); return o && o.withFileTypes ? r.map(dirent) : r; },
  stat: async (p) => stats(await call("stat", P(p))),
  lstat: async (p) => stats(await call("stat", P(p))),
  async access(p) { await call("stat", P(p)); },
  async mkdir(p, o) { await call("mkdir", P(p), { recursive: Boolean(o && o.recursive) }); },
  rm: (p, o) => call("rm", P(p), { recursive: Boolean(o && o.recursive), force: Boolean(o && o.force) }),
  rmdir: (p, o) => call("rm", P(p), { recursive: Boolean(o && o.recursive) }),
  unlink: (p) => call("rm", P(p), {}),
  rename: (a, b) => call("mv", P(a), P(b)),
  copyFile: (a, b) => call("cp", P(a), P(b), {}),
  cp: (a, b, o) => call("cp", P(a), P(b), { recursive: Boolean(o && o.recursive) }),
  realpath: (p) => call("realpath", P(p)),
};
`;

const SYNC = "readFileSync writeFileSync appendFileSync existsSync readdirSync statSync lstatSync accessSync mkdirSync rmSync rmdirSync unlinkSync renameSync copyFileSync cpSync realpathSync openSync";

/** The fs module's source: node:fs (with .promises, callbacks and sync stubs) or node:fs/promises. */
export function fsShim(which: "fs" | "fs/promises"): string {
  if (which === "fs/promises")
    return `${CORE}
export const { ${Object.keys({ readFile: 0, writeFile: 0, appendFile: 0, readdir: 0, stat: 0, lstat: 0, access: 0, mkdir: 0, rm: 0, rmdir: 0, unlink: 0, rename: 0, copyFile: 0, cp: 0, realpath: 0 }).join(", ")} } = promises;
export default promises;`;
  return `${CORE}
const back = (f) => (...a) => { const cb = typeof a[a.length - 1] === "function" ? a.pop() : null; const p = f(...a); if (cb) p.then((v) => cb(null, v), (e) => cb(e)); };
const fs = { promises, constants: { F_OK: 0, R_OK: 4, W_OK: 2, X_OK: 1 } };
for (const [k, f] of Object.entries(promises)) fs[k] = back(f);
fs.exists = (p, cb) => { call("exists", P(p)).then((v) => cb(v), () => cb(false)); };
for (const k of ${JSON.stringify(SYNC.split(" "))})
  fs[k] = () => { throw Object.assign(new Error("fs." + k + " isn't available here: only async fs works (fs/promises, or callbacks)"), { code: "ERR_SYNC_FS" }); };
export const { ${["promises", "constants", "exists", "readFile", "writeFile", "appendFile", "readdir", "stat", "lstat", "access", "mkdir", "rm", "rmdir", "unlink", "rename", "copyFile", "cp", "realpath", ...SYNC.split(" ")].join(", ")} } = fs;
export default fs;`;
}

/** Specifiers the shim answers, and which module each gets. */
export const FS_SPECS: Record<string, "fs" | "fs/promises"> = { fs: "fs", "node:fs": "fs", "fs/promises": "fs/promises", "node:fs/promises": "fs/promises" };
