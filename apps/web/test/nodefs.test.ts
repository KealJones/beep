import assert from "node:assert/strict";
import { test } from "node:test";
import { fsCall, fsShim, snapshot, type FsLike, type Snapshot } from "../src/nodefs.ts";

/** An in-memory FsLike: files by path; folders are every parent of a file, plus `dirs`. */
function memFs(files: Record<string, string>, dirs: string[] = []) {
  const data = new Map<string, Uint8Array>(Object.entries(files).map(([p, t]) => [p, new TextEncoder().encode(t)]));
  const folders = new Set(["/", ...dirs]);
  for (const p of data.keys()) for (let d = p.slice(0, p.lastIndexOf("/")); d; d = d.slice(0, d.lastIndexOf("/"))) folders.add(d);
  const calls: string[] = [];
  const missing = (p: string) => Object.assign(new Error(`ENOENT ${p}`), { code: "ENOENT" });
  const fs: FsLike = {
    readFile: async (p) => new TextDecoder().decode(data.get(p) ?? (() => { throw missing(p); })()),
    readFileBuffer: async (p) => { calls.push(`read ${p}`); const d = data.get(p); if (!d) throw missing(p); return d; },
    writeFile: async (p, d) => { calls.push(`write ${p}`); data.set(p, typeof d === "string" ? new TextEncoder().encode(d) : d); },
    appendFile: async (p, d) => { calls.push(`append ${p}`); },
    exists: async (p) => data.has(p) || folders.has(p),
    stat: async (p) => {
      if (folders.has(p)) return { isFile: false, isDirectory: true, size: 0, mode: 0o755, mtime: new Date(1000) };
      const d = data.get(p);
      if (!d) throw missing(p);
      return { isFile: true, isDirectory: false, size: d.length, mode: 0o644, mtime: new Date(2000) };
    },
    mkdir: async (p) => { calls.push(`mkdir ${p}`); folders.add(p); },
    readdir: async (p) => {
      if (!folders.has(p)) throw missing(p);
      const kids = [...data.keys(), ...folders].filter((k) => k !== p && k.startsWith(p === "/" ? "/" : p + "/") && !k.slice(p.length + 1).includes("/"));
      return [...new Set(kids.map((k) => k.slice(k.lastIndexOf("/") + 1)))].sort();
    },
    rm: async (p) => { calls.push(`rm ${p}`); data.delete(p); },
    cp: async (a, b) => { calls.push(`cp ${a} ${b}`); },
    mv: async (a, b) => { calls.push(`mv ${a} ${b}`); },
    realpath: async (p) => p,
  };
  return { fs, data, calls };
}

test("fsCall works on any of the shell's files: relative to cwd, through .., and outside cwd", async () => {
  const { fs, data, calls } = memFs({ "/home/proj/a.txt": "a", "/repos/x/README.md": "x" });
  await fsCall(fs, "/home/proj", "writeFile", ["out.txt", "1"]);
  await fsCall(fs, "/home/proj", "writeFile", ["../up.txt", "2"]);
  await fsCall(fs, "/home/proj", "writeFile", ["/repos/x/new.md", "3"]);
  await fsCall(fs, "/", "rm", ["repos/x/README.md", {}]);
  assert.deepEqual(calls, ["write /home/proj/out.txt", "write /home/up.txt", "write /repos/x/new.md", "rm /repos/x/README.md"]);
  assert.equal(new TextDecoder().decode(data.get("/home/up.txt")), "2");
  assert.equal(await fsCall(fs, "/home/proj", "readFile", ["a.txt"]), "a");
  await assert.rejects(fsCall(fs, "/home", "readFile", ["nope"]), (e: Error & { code?: string; path?: string }) => e.code === "ENOENT" && e.path === "/home/nope");
  await assert.rejects(fsCall(fs, "/home", "chown", ["a"]), /ENOSYS/);
});

test("snapshot copies the roots (breadth first), their parents and imported files, and marks what it left out", async () => {
  const { fs } = memFs({ "/home/p/a.txt": "aa", "/home/p/big.bin": "x".repeat(50), "/home/p/sub/deep/z.txt": "z", "/tmp/t.txt": "t", "/repos/r/f": "f" });
  const s = await snapshot(fs, "/home/p", ["/home/p", "/home/p/sub", "/tmp"], { "/repos/r/lib.js": "export {}" }, { entries: 4, bytes: 1000, file: 10 });
  assert.deepEqual(s.roots, ["/home/p", "/tmp"]);
  assert.equal(s.cut, true);
  const e = s.entries;
  assert.equal(e["/"]!.dir, true);
  assert.equal((e["/home"] as { names?: string[] }).names, undefined, "parents aren't listed");
  assert.deepEqual((e["/home/p"] as { names?: string[] }).names, ["a.txt", "big.bin", "sub"]);
  assert.equal(new TextDecoder().decode((e["/home/p/a.txt"] as { data?: Uint8Array }).data), "aa");
  assert.equal((e["/home/p/big.bin"] as { data?: Uint8Array }).data, undefined, "past the per-file limit");
  assert.equal((e["/home/p/big.bin"] as { size: number }).size, 50);
  assert.deepEqual((e["/tmp"] as { names?: string[] }).names, ["t.txt"]);
  assert.equal(e["/home/p/sub"]!.dir, true);
  assert.equal((e["/home/p/sub"] as { names?: string[] }).names, undefined, "past the entry limit: kept, unlisted");
  assert.equal(e["/home/p/sub/deep"], undefined);
  assert.equal(new TextDecoder().decode((e["/repos/r/lib.js"] as { data?: Uint8Array }).data), "export {}");
  assert.equal(e["/repos/r/f"], undefined);
});

/** Imports a fresh copy of the shim with this snapshot; sync changes and async calls are recorded. */
let n = 0;
async function shim(snap: Snapshot, answer: (op: string, args: unknown[]) => unknown = () => undefined) {
  const told: [string, unknown[]][] = [];
  const asked: [string, unknown[]][] = [];
  const g = globalThis as Record<string, unknown>;
  g.__beep_mem = undefined;
  g.__beep_snap = snap;
  g.__beep_fsSync = (op: string, args: unknown[]) => told.push([op, args]);
  g.__beep_fs = async (op: string, args: unknown[]) => (asked.push([op, args]), answer(op, args));
  const src = fsShim() + `\n// ${n++}`;
  const mod = await import("data:text/javascript;base64," + Buffer.from(src).toString("base64"));
  return { fs: mod.default, mod, told, asked };
}

const enc = (s: string) => new TextEncoder().encode(s);
const snap = (): Snapshot => ({
  cwd: "/home/p",
  roots: ["/home/p"],
  cut: false,
  entries: {
    "/": { dir: true, mode: 0o755, mtimeMs: 0 },
    "/home": { dir: true, mode: 0o755, mtimeMs: 0 },
    "/home/p": { dir: true, names: ["a.txt", "sub", "big.bin"], mode: 0o755, mtimeMs: 0 },
    "/home/p/a.txt": { size: 5, mode: 0o644, mtimeMs: 1000, data: enc("hello") },
    "/home/p/big.bin": { size: 99, mode: 0o644, mtimeMs: 1000 },
    "/home/p/sub": { dir: true, names: [], mode: 0o755, mtimeMs: 0 },
  },
});

test("sync reads come from the snapshot", async () => {
  const { fs, mod } = await shim(snap());
  assert.equal(fs.readFileSync("a.txt", "utf8"), "hello");
  assert.equal(mod.readFileSync("/home/p/a.txt").toString(), "hello");
  assert.ok(Buffer.isBuffer(fs.readFileSync("a.txt")));
  assert.equal(fs.existsSync("a.txt"), true);
  assert.equal(fs.existsSync("nope.txt"), false);
  assert.equal(fs.existsSync("/home"), true);
  assert.equal(fs.statSync("a.txt").size, 5);
  assert.equal(fs.statSync("sub").isDirectory(), true);
  assert.equal(fs.statSync("nope", { throwIfNoEntry: false }), undefined);
  assert.deepEqual(fs.readdirSync("."), ["a.txt", "big.bin", "sub"]);
  assert.deepEqual(fs.readdirSync(".", { withFileTypes: true }).map((d: { name: string; isDirectory(): boolean }) => [d.name, d.isDirectory()]), [["a.txt", false], ["big.bin", false], ["sub", true]]);
  assert.throws(() => fs.readFileSync("nope.txt"), (e: Error & { code?: string }) => e.code === "ENOENT" && !/copy of/.test(e.message));
  assert.throws(() => fs.readFileSync("/repos/x/f"), (e: Error & { code?: string }) => e.code === "ENOENT" && /sync fs sees a copy of \/home\/p/.test(e.message));
  assert.throws(() => fs.readFileSync("big.bin"), /not copied for sync reads/);
  assert.throws(() => fs.readdirSync("/home"), /not copied for sync reads/);
  assert.throws(() => fs.readFileSync("sub"), /EISDIR/);
  assert.throws(() => fs.openSync("a.txt"), /no file descriptors/);
});

test("sync writes change the copy at once and tell the page, in order", async () => {
  const { fs, told } = await shim(snap());
  fs.writeFileSync("b.txt", "one");
  fs.appendFileSync("b.txt", " two");
  assert.equal(fs.readFileSync("b.txt", "utf8"), "one two");
  assert.equal(fs.mkdirSync("x/y", { recursive: true }), "/home/p/x");
  fs.writeFileSync("x/y/z.json", JSON.stringify({ ok: true }));
  fs.renameSync("x/y/z.json", "x/z.json");
  fs.copyFileSync("a.txt", "/tmp/a-copy.txt");
  fs.unlinkSync("a.txt");
  fs.rmSync("x/y", { recursive: true });
  assert.deepEqual(fs.readdirSync(".").sort(), ["b.txt", "big.bin", "sub", "x"]);
  assert.deepEqual(fs.readdirSync("x"), ["z.json"]);
  assert.equal(JSON.parse(fs.readFileSync("x/z.json", "utf8")).ok, true);
  assert.throws(() => fs.mkdirSync("sub"), /EEXIST/);
  assert.throws(() => fs.writeFileSync("missing/dir/f.txt", "x"), /ENOENT/);
  assert.throws(() => fs.rmSync("sub"), /is a directory/);
  assert.deepEqual(
    told.map(([op, a]) => [op, ...a.map((x) => (x instanceof Uint8Array ? new TextDecoder().decode(x) : x))]),
    [
      ["writeFile", "/home/p/b.txt", "one"],
      ["writeFile", "/home/p/b.txt", "one two"],
      ["mkdir", "/home/p/x/y", { recursive: true }],
      ["writeFile", "/home/p/x/y/z.json", '{"ok":true}'],
      ["mv", "/home/p/x/y/z.json", "/home/p/x/z.json"],
      ["cp", "/home/p/a.txt", "/tmp/a-copy.txt", {}],
      ["rm", "/home/p/a.txt", { force: true }],
      ["rm", "/home/p/x/y", { recursive: true, force: true }],
    ],
  );
});

test("async calls go to the page live, take absolute paths, and keep the copy in step", async () => {
  const { fs, asked } = await shim(snap(), (op) => (op === "readFileBuffer" ? enc("from the page") : op === "readdir" ? [{ name: "q", isFile: true, isDirectory: false }] : undefined));
  assert.equal(await fs.promises.readFile("/repos/x/f", "utf8"), "from the page");
  await fs.promises.writeFile("new.txt", "async");
  assert.equal(fs.readFileSync("new.txt", "utf8"), "async");
  const viaCallback = await new Promise((ok) => fs.readFile("a.txt", "utf8", (e: unknown, d: string) => ok([e, d])));
  assert.deepEqual(viaCallback, [null, "from the page"]);
  const dirents = await fs.promises.readdir("sub", { withFileTypes: true });
  assert.equal(dirents[0].isFile(), true);
  assert.deepEqual(asked.map(([op, a]) => [op, a[0]]), [["readFileBuffer", "/repos/x/f"], ["writeFile", "/home/p/new.txt"], ["readFileBuffer", "/home/p/a.txt"], ["readdir", "/home/p/sub"]]);
});

test("the shim fills in another fs object (esm.sh's) so packages get the same calls", async () => {
  const theirs: { promises: { readFile: unknown }; readFileSync: (p: string, o?: string) => unknown; watch: () => string } = { promises: { readFile: () => "stub" }, readFileSync: () => { throw new Error("[unenv] fs.readFileSync is not implemented yet!"); }, watch: () => "theirs" };
  const g = globalThis as Record<string, unknown>;
  g.__beep_theirs = theirs;
  const esm = "data:text/javascript;base64," + Buffer.from("export default globalThis.__beep_theirs; export const watch = () => 'theirs';").toString("base64");
  g.__beep_mem = undefined;
  g.__beep_snap = snap();
  const mod = await import("data:text/javascript;base64," + Buffer.from(fsShim(esm) + `\n// ${n++}`).toString("base64"));
  assert.equal(theirs.readFileSync("a.txt", "utf8"), "hello");
  assert.equal(theirs.promises.readFile, mod.default.promises.readFile);
  assert.equal(mod.watch(), "theirs", "what the shim doesn't have passes through");
});
