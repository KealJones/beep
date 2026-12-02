import assert from "node:assert/strict";
import { test } from "node:test";
import ts from "typescript";
import { CdnFs, parseListing, type Io } from "../src/toolchain/cdnfs.ts";
import { ownerOf, type Layout } from "../src/toolchain/pins.ts";
import { runTsc, toolFs, type SyncFs } from "../src/toolchain/tsc.ts";
import { npxArgs, wasmSwap } from "../src/toolchain/commands.ts";
import { runtimeImports } from "../src/toolchain/bundle.ts";
import { goFs } from "../src/toolchain/gofs.ts";

/** A sync fs over a path → text map (folders implied by the paths). */
function memFs(files: Record<string, string>): SyncFs & { files: Record<string, string> } {
  const isDir = (p: string) => Object.keys(files).some((f) => f.startsWith(p === "/" ? "/" : p + "/"));
  const enoent = () => Object.assign(new Error("ENOENT"), { code: "ENOENT" });
  return {
    files,
    readFileSync: (p) => {
      if (!(p in files)) throw enoent();
      return files[p]!;
    },
    writeFileSync: (p, d) => void (files[p] = d),
    statSync: (p) =>
      p in files ? { isFile: () => true, isDirectory: () => false, size: files[p]!.length, mtime: new Date(0) } : isDir(p) ? { isFile: () => false, isDirectory: () => true, size: 0, mtime: new Date(0) } : undefined,
    readdirSync: (p) => {
      const pre = p === "/" ? "/" : p + "/";
      return [...new Set(Object.keys(files).filter((f) => f.startsWith(pre)).map((f) => f.slice(pre.length).split("/")[0]!))];
    },
    mkdirSync: () => undefined,
    unlinkSync: (p) => void delete files[p],
  };
}

/** A CDN with one package per name@version: its files by path inside it. */
function fakeCdn(pkgs: Record<string, Record<string, string>>): Io & { urls: string[] } {
  const urls: string[] = [];
  const enc = new TextEncoder();
  return {
    urls,
    getSync(url) {
      urls.push(url);
      const list = /data\.jsdelivr\.com\/v1\/packages\/npm\/(.+)\?structure=flat$/.exec(url);
      if (list) {
        const files = pkgs[list[1]!];
        return files ? { status: 200, body: enc.encode(JSON.stringify({ files: Object.entries(files).map(([name, t]) => ({ name: "/" + name, size: t.length })) })) } : { status: 404, body: new Uint8Array() };
      }
      const raw = /cdn\.jsdelivr\.net\/npm\/((?:@[^/]+\/)?[^/]+)\/(.+)$/.exec(url);
      const t = raw ? pkgs[raw[1]!]?.[raw[2]!] : undefined;
      return t === undefined ? { status: 404, body: new Uint8Array() } : { status: 200, body: enc.encode(t) };
    },
  };
}

test("ownerOf: a package at the root's node_modules, and a path above every package, both end", () => {
  const layout: Layout = { root: "/", source: "package-lock.json", packages: { "/node_modules/a": { name: "a", version: "1.0.0" } }, skipped: [], workspaces: [] };
  assert.deepEqual(ownerOf(layout, "/node_modules/a/x.d.ts"), { dir: "/node_modules/a", pkg: { name: "a", version: "1.0.0" }, rel: "x.d.ts" });
  assert.equal(ownerOf(layout, "/node_modules/b"), null);
  assert.equal(ownerOf(layout, "/p/node_modules/b/node_modules/c"), null);
});

test("parseListing knows each folder's names", () => {
  const l = parseListing(JSON.stringify({ files: [{ name: "/package.json", size: 2 }, { name: "/lib/a.d.ts", size: 1 }, { name: "/lib/sub/b.d.ts", size: 1 }] }));
  assert.deepEqual([...l.names.get("")!].sort(), ["lib", "package.json"]);
  assert.deepEqual([...l.names.get("lib")!].sort(), ["a.d.ts", "sub"]);
  assert.ok(l.dirs.has("lib/sub"));
});

test("tsc: the real compiler over the shell's files and node_modules from the CDN, workspace links followed", () => {
  const fs = memFs({
    "/p/package.json": JSON.stringify({ name: "p", workspaces: ["packages/*"] }),
    "/p/tsconfig.json": JSON.stringify({ compilerOptions: { strict: true, noEmit: true, module: "nodenext", moduleResolution: "nodenext", target: "es2022", types: [] }, include: ["src"] }),
    "/p/src/main.ts": `import { greet } from "@w/lib";\nimport { ok } from "dep";\nconst n: number = greet("x");\nexport const b: boolean = ok;\n`,
    "/p/packages/lib/package.json": JSON.stringify({ name: "@w/lib", type: "module", exports: "./index.ts" }),
    "/p/packages/lib/index.ts": `export const greet = (s: string): string => s;\n`,
  });
  // TypeScript's own lib files come from this test's typescript (as the CDN would serve them at the same version).
  const libDir = new URL("../../../node_modules/typescript/lib/", import.meta.url).pathname;
  const tsLib = Object.fromEntries(ts.sys.readDirectory(libDir, [".d.ts"], undefined, ["lib.*.d.ts"], 1).map((f) => [`lib/${f.slice(f.lastIndexOf("/") + 1)}`, ts.sys.readFile(f)!]));
  const io = fakeCdn({
    [`typescript@${ts.version}`]: { "package.json": "{}", ...tsLib },
    "dep@1.0.0": { "package.json": JSON.stringify({ name: "dep", types: "index.d.ts" }), "index.d.ts": "export declare const ok: string;\n" },
  });
  const layout: Layout = {
    root: "/p",
    source: "package-lock.json",
    packages: {
      "/p/node_modules/typescript": { name: "typescript", version: ts.version },
      "/p/node_modules/dep": { name: "dep", version: "1.0.0" },
      "/p/node_modules/@w/lib": { name: "@w/lib", version: "0.0.0", link: "/p/packages/lib" },
    },
    skipped: [],
    workspaces: ["/p/packages/lib"],
  };
  const cdn = new CdnFs(layout, io);
  let out = "";
  const code = runTsc(ts as never, toolFs(fs, cdn), { cwd: "/p", args: ["-p", "."], tsDir: "/p/node_modules/typescript", out: { write: (s) => void (out += s) } });
  assert.equal(code, 2, out);
  assert.deepEqual(out.match(/^\S+\(\d+,\d+\): error TS\d+/gm), ["src/main.ts(3,7): error TS2322", "src/main.ts(4,14): error TS2322"]);
  // Only what tsc read was fetched: no file of dep's beyond its package.json and types.
  assert.ok(io.urls.every((u) => !u.includes("dep@1.0.0/") || /package\.json|index\.d\.ts/.test(u)), io.urls.join("\n"));
});

test("npxArgs: npx's own options, then the command and its arguments", () => {
  assert.deepEqual(npxArgs(["-y", "-p", "typescript@5.9.3", "tsc", "--noEmit"]), { packages: ["typescript@5.9.3"], command: "tsc", args: ["--noEmit"], call: "" });
  assert.deepEqual(npxArgs(["--package=a", "--package", "b", "x", "-p", "y"]), { packages: ["a", "b"], command: "x", args: ["-p", "y"], call: "" });
  assert.equal(npxArgs(["-c", "echo hi"]).call, "echo hi");
});

test("runtimeImports: computed import() goes to the run's hook; literals, methods and plain templates stay", () => {
  const code = [
    `const a = import("./x.js");`,
    "const b = import(url);",
    "const c = require(`./locale/${l}.js`);",
    "const d = require(`util`);",
    "class M { import(spec) { return spec; } }",
    `const e = new Function("m", "return import(m)");`,
  ].join("\n");
  const out = runtimeImports(code, "/p/a.js").split("\n");
  assert.equal(out[0], `const a = import("./x.js");`);
  assert.equal(out[1], `const b = __beep_import("/p/a.js")(url);`);
  assert.equal(out[2], "const c = (0, require)(`./locale/${l}.js`);");
  assert.equal(out[3], "const d = require(`util`);");
  assert.equal(out[4], "class M { import(spec) { return spec; } }");
  assert.equal(out[5], `const e = new Function("m", "return globalThis.__beep_import(\\"/p/a.js\\")(m)");`);
});

test("wasmSwap: native packages and the wasm build run instead", () => {
  assert.equal(wasmSwap("esbuild"), "esbuild-wasm");
  assert.equal(wasmSwap("@esbuild/linux-x64"), "esbuild-wasm");
  assert.equal(wasmSwap("rollup"), "@rollup/wasm-node");
  assert.equal(wasmSwap("@rollup/rollup-darwin-arm64"), "@rollup/wasm-node");
  assert.equal(wasmSwap("prettier"), null);
});

test("CdnFs: the project folder lists node_modules, and a workspace link reads like npm's symlink", () => {
  const layout: Layout = { root: "/p", source: "package-lock.json", packages: { "/p/node_modules/a": { name: "a", version: "1.0.0" }, "/p/node_modules/@w/lib": { name: "@w/lib", version: "0.0.0", link: "/p/packages/lib" } }, skipped: [], workspaces: [] };
  const cdn = new CdnFs(layout, {});
  assert.deepEqual(cdn.readdirSync("/p"), ["node_modules"]);
  assert.deepEqual(cdn.readdirSync("/p/node_modules"), ["@w", "a"]);
  const fs = memFs({ "/p/packages/lib/index.ts": "x" });
  const files = toolFs(fs, cdn);
  assert.equal(files.link("/p/node_modules/@w/lib"), "/p/packages/lib");
  assert.equal(files.realpath("/p/node_modules/@w/lib/index.ts"), "/p/packages/lib/index.ts");
  assert.deepEqual(files.list("/p"), ["node_modules", "packages"]);
  let target = "";
  goFs(files, {} as never, { stdout() {}, stderr() {} }, "/p").readlink("node_modules/@w/lib", (_e, t) => void (target = String(t)));
  return new Promise<void>((done) => queueMicrotask(() => (assert.equal(target, "../../packages/lib"), done())));
});
