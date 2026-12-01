/**
 * node (scripts, -e, node --test) and npm (install, ci, run, test, ls) for the bash tool. Nothing is installed:
 * versions come from the lockfile (or package.json ranges, pinned once), code from esm.sh at those versions, and
 * TypeScript files have their types stripped (esbuild-wasm), like Node 22.18+.
 */

import { BUILTINS, ESM, findDeps, globalsFor, link, remoteUrl, scan, servedVersion, splitSpec, TS_FILE, usesModules, type Loader } from "../esm.ts";
import { FS_SPECS, fsCall, fsPromisesShim, fsShim, snapshot, type FsLike } from "../nodefs.ts";
import type { Job, OnFs } from "../runner.ts";
import { dirOf, esmUrl, findPkg, join, JSDELIVR, pinsFile, resolveUrl, splitName, summary, wanted, withPins, type Layout } from "./pins.ts";
import { CdnFs } from "./cdnfs.ts";
import { inPackage, NODE } from "./resolve.ts";
import { bundleForRun, buildErrors, type BundleIo, type EsbuildApi } from "./bundle.ts";
import { bareImport, loadEsbuild, loadProject, stripTypes, workspaceEntry, type Project } from "./project.ts";
import { addResult, emptyResult, footer, NODE_TEST_SRC, RESULT_MARK, takeResult, type FileResult } from "./testapi.ts";

export type Result = { stdout: string; stderr: string; exitCode: number };
export type ShellCtx = {
  stdin?: string;
  cwd: string;
  fs: { readFile(p: string): Promise<string>; writeFile(p: string, data: string): Promise<void>; resolvePath(base: string, p: string): string };
  exec?: (cmd: string, opts: { cwd: string; stdin?: string; env?: Record<string, string> }) => Promise<Result>;
};
export type CmdEnv = {
  fetch: typeof fetch;
  runJs: (job: Job, ms?: number, onFs?: OnFs) => Promise<Result>;
  /** Strips TypeScript types; esbuild-wasm in the page when left out. */
  transform?: (code: string, path: string) => Promise<string>;
  /** esbuild (esbuild-wasm from jsDelivr in the page when left out). */
  esbuild?: () => Promise<EsbuildApi>;
  /** The URL of workerlib.ts for the Worker (liburl.ts, built by Vite, when left out). */
  libUrl?: () => Promise<string>;
};

const libUrlOf = (env: CmdEnv) => (env.libUrl ? env.libUrl() : import("./liburl.ts").then((m) => m.default));

/** A bigger copy for the toolchain than plain node gets: a project's sources (node_modules and .git aren't copied). */
export const TOOL_SNAP = { entries: 20000, bytes: 96 << 20, file: 16 << 20 };

/**
 * node:crypto: esm.sh's (unenv) for what it has (randomBytes, randomUUID, webcrypto), plus createHash, createHmac,
 * hash, pbkdf2Sync, timingSafeEqual and randomInt on @noble/hashes, which unenv leaves unimplemented. Ciphers, keys
 * and sign/verify stay unenv's "not implemented".
 */
export const CRYPTO_SHIM = `import * as base from "${ESM}/node/crypto.mjs";
import { sha224, sha256, sha384, sha512 } from "${ESM}/@noble/hashes@1.8.0/sha2";
import { md5, sha1, ripemd160 } from "${ESM}/@noble/hashes@1.8.0/legacy";
import { sha3_256, sha3_512 } from "${ESM}/@noble/hashes@1.8.0/sha3";
import { hmac } from "${ESM}/@noble/hashes@1.8.0/hmac";
import { pbkdf2 as nPbkdf2 } from "${ESM}/@noble/hashes@1.8.0/pbkdf2";
import { Buffer as B } from "${ESM}/node/buffer.mjs";
export * from "${ESM}/node/crypto.mjs";
const algs = { md5, sha1, ripemd160, rmd160: ripemd160, sha224, sha256, sha384, sha512, "sha3-256": sha3_256, "sha3-512": sha3_512 };
const algOf = (a) => { const h = algs[String(a).toLowerCase().replace(/^rsa-/, "")]; if (!h) throw Object.assign(new Error("Digest method not supported"), { code: "ERR_CRYPTO_INVALID_DIGEST" }); return h; };
const bytes = (d, enc) => typeof d === "string" ? new Uint8Array(B.from(d, enc || "utf8")) : d instanceof Uint8Array ? d : new Uint8Array(d.buffer ?? d, d.byteOffset ?? 0, d.byteLength ?? d.length);
const out = (u, enc) => { const b = B.from(u); return enc && enc !== "buffer" ? b.toString(enc) : b; };
class Hasher { constructor(h) { this.h = h; } update(d, enc) { this.h.update(bytes(d, enc)); return this; } digest(enc) { return out(this.h.digest(), enc); } copy() { return new Hasher(this.h.clone()); } }
export const createHash = (alg) => new Hasher(algOf(alg).create());
export const createHmac = (alg, key) => new Hasher(hmac.create(algOf(alg), bytes(key)));
export const hash = (alg, data, enc = "hex") => createHash(alg).update(data).digest(enc);
export const getHashes = () => Object.keys(algs);
export const pbkdf2Sync = (pw, salt, c, dkLen, digest) => B.from(nPbkdf2(algOf(digest), bytes(pw), bytes(salt), { c, dkLen }));
export const pbkdf2 = (pw, salt, c, dkLen, digest, cb) => { try { const r = pbkdf2Sync(pw, salt, c, dkLen, digest); setTimeout(() => cb(null, r)); } catch (e) { setTimeout(() => cb(e)); } };
export const timingSafeEqual = (a, b) => { if (a.length !== b.length) throw new RangeError("Input buffers must have the same byte length"); let d = 0; for (let i = 0; i < a.length; i++) d |= a[i] ^ b[i]; return d === 0; };
export const randomInt = (min, max, cb) => { if (max === undefined || typeof max === "function") { cb = max; max = min; min = 0; } const v = min + Math.floor((globalThis.crypto.getRandomValues(new Uint32Array(1))[0] / 2 ** 32) * (max - min)); if (cb) { cb(null, v); return; } return v; };
const all = { ...(base.default ?? base), createHash, createHmac, hash, getHashes, pbkdf2, pbkdf2Sync, timingSafeEqual, randomInt };
export default all;`;

const say = (stdout: string): Result => ({ stdout: stdout.endsWith("\n") ? stdout : stdout + "\n", stderr: "", exitCode: 0 });
const fail = (stderr: string, exitCode = 1): Result => ({ stdout: "", stderr: stderr.endsWith("\n") ? stderr : stderr + "\n", exitCode });

const fsOf = (c: ShellCtx) => c.fs as unknown as FsLike;
const exists = (c: ShellCtx) => (p: string) => fsOf(c).exists(p).catch(() => false);
const readFs = (c: ShellCtx) => ({ readFile: (p: string) => c.fs.readFile(p), exists: exists(c) });

// ── node ─────────────────────────────────────────────────────────────────

export type NodeOpts = {
  eval?: string;
  print?: string;
  test: boolean;
  testPattern?: string;
  testOnly: boolean;
  script?: string;
  args: string[];
  version: boolean;
  error?: string;
};

/** Node's own options (before the script), then the script and its arguments. Unknown --flags are taken and ignored. */
export function nodeArgs(argv: string[]): NodeOpts {
  const o: NodeOpts = { test: false, testOnly: false, args: [], version: false };
  const withValue = new Set(["-e", "--eval", "-p", "--print", "-r", "--require", "--import", "--input-type", "--test-reporter", "--test-reporter-destination", "--test-name-pattern", "--test-concurrency", "--test-timeout", "--loader", "--experimental-loader", "--conditions", "-C", "--env-file", "--max-old-space-size", "--stack-size"]);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (o.script !== undefined || (o.test && !a.startsWith("-"))) {
      if (o.test) o.args.push(a);
      else o.args.push(a);
      continue;
    }
    if (a === "--") {
      o.script = argv[i + 1];
      o.args.push(...argv.slice(i + 2));
      break;
    }
    if (!a.startsWith("-") || a === "-") {
      o.script = a;
      continue;
    }
    const [flag, inline] = a.includes("=") ? [a.slice(0, a.indexOf("=")), a.slice(a.indexOf("=") + 1)] : [a, undefined];
    const value = () => inline ?? argv[++i];
    if (flag === "-v" || flag === "--version") o.version = true;
    else if (flag === "--test") o.test = true;
    else if (flag === "--test-only") o.testOnly = true;
    else if (flag === "-e" || flag === "--eval") o.eval = value();
    else if (flag === "-p" || flag === "--print") o.print = value();
    else if (flag === "--test-name-pattern") o.testPattern = value();
    else if (withValue.has(flag) && inline === undefined) i++;
  }
  return o;
}

/** What node says for -v: the Node version the shell copies (type stripping on, like 22.18+). */
export const NODE_VERSION = "v22.18.0";

/**
 * Browser globals Node doesn't have, made plain writable undefined values in the Worker, and Headers, Request and
 * Response that keep every header they're given (a browser drops Origin, Cookie and the like; Node doesn't). Code
 * and tests (globalThis.caches = …, new Request(url, { headers: { Origin } })) then see what they see in Node.
 */
export const NODE_GLOBALS = String.raw`globalThis.global ??= globalThis;
for (const k of ["caches", "indexedDB", "localStorage", "sessionStorage", "importScripts", "FileReaderSync"]) try { Object.defineProperty(self, k, { value: undefined, writable: true, configurable: true, enumerable: false }); } catch {}
// Node 22's navigator: no gpu, storage or serviceWorker, so code that looks for them takes its Node path.
try { Object.defineProperty(self, "navigator", { value: { hardwareConcurrency: navigator.hardwareConcurrency || 4, language: "en-US", languages: ["en-US"], platform: "linux", userAgent: "Node.js/22" }, writable: true, configurable: true }); } catch {}
{
  const RealHeaders = Headers, RealRequest = Request, RealResponse = Response;
  const pairs = (init) => !init ? [] : typeof init[Symbol.iterator] === "function" ? [...init] : Object.entries(init);
  class NodeHeaders {
    #m = new Map();
    constructor(init) { for (const [k, v] of pairs(init)) this.append(k, v); }
    append(k, v) { k = String(k).toLowerCase(); v = String(v); this.#m.set(k, this.#m.has(k) ? (k === "set-cookie" ? [].concat(this.#m.get(k), v) : this.#m.get(k) + ", " + v) : (k === "set-cookie" ? [v] : v)); }
    set(k, v) { k = String(k).toLowerCase(); this.#m.set(k, k === "set-cookie" ? [String(v)] : String(v)); }
    get(k) { const v = this.#m.get(String(k).toLowerCase()); return v === undefined ? null : Array.isArray(v) ? v.join(", ") : v; }
    getSetCookie() { return [].concat(this.#m.get("set-cookie") ?? []); }
    has(k) { return this.#m.has(String(k).toLowerCase()); }
    delete(k) { this.#m.delete(String(k).toLowerCase()); }
    forEach(f, that) { for (const [k, v] of this) f.call(that, v, k, this); }
    *entries() { for (const k of [...this.#m.keys()].sort()) yield [k, this.get(k)]; }
    *keys() { for (const [k] of this.entries()) yield k; }
    *values() { for (const [, v] of this.entries()) yield v; }
    [Symbol.iterator]() { return this.entries(); }
    get [Symbol.toStringTag]() { return "Headers"; }
  }
  class NodeRequest extends RealRequest {
    #h;
    constructor(input, init = {}) { super(input, init); this.#h = new NodeHeaders(init.headers ?? (input && typeof input === "object" && input.headers) ?? super.headers); }
    get headers() { return this.#h; }
    clone() { return new NodeRequest(super.clone(), { headers: this.#h }); }
  }
  class NodeResponse extends RealResponse {
    #h;
    constructor(body, init = {}) { super(body, init); this.#h = new NodeHeaders(init.headers ?? super.headers); }
    get headers() { return this.#h; }
    clone() { return new NodeResponse(super.clone().body, { status: this.status, statusText: this.statusText, headers: this.#h }); }
    static json(data, init = {}) { const h = new NodeHeaders(init.headers); if (!h.has("content-type")) h.set("content-type", "application/json"); return new NodeResponse(JSON.stringify(data), { ...init, headers: h }); }
    static redirect(url, status = 302) { return new NodeResponse(null, { status, headers: { location: String(url) } }); }
    static error() { return RealResponse.error(); }
  }
  Object.assign(self, { Headers: NodeHeaders, Request: NodeRequest, Response: NodeResponse });
}`;

/**
 * node:module: esm.sh's, with createRequire. require() is sync, so the packages a file requires with a plain string
 * are imported up front (requireHead) and require() hands them over; .json files are read through node:fs.
 */
export const moduleShim = (fsUrl: string) => `import * as base from "${ESM}/node/module.mjs";
import fs from ${JSON.stringify(fsUrl)};
export * from "${ESM}/node/module.mjs";
const loaded = (globalThis.__beep_required ??= {});
const interop = (m) => { if (!m || typeof m !== "object" || !("default" in m)) return m; const d = m.default; const named = Object.keys(m).filter((k) => k !== "default"); return d && (typeof d === "object" || typeof d === "function") && named.every((k) => k in d) ? d : m; };
const dirOf = (p) => p.slice(0, p.lastIndexOf("/")) || "/";
export function createRequire(from) {
  const base = String(from).startsWith("file://") ? decodeURIComponent(new URL(String(from)).pathname) : String(from);
  const req = (spec) => {
    const m = loaded[spec] ?? loaded[String(spec).replace(/^node:/, "")];
    if (m) return interop(m);
    if (/^\\.{0,2}\\//.test(spec) && /\\.json$/.test(spec)) { const p = spec.startsWith("/") ? spec : dirOf(base) + "/" + spec; return JSON.parse(fs.readFileSync(p, "utf8")); }
    throw Object.assign(new Error("Cannot find module '" + spec + "' (require here only knows modules a file requires with a plain string, loaded before it runs, and .json files)"), { code: "MODULE_NOT_FOUND" });
  };
  // With node_modules from the CDN (workerlib): Node's lookup, throwing when it isn't there.
  req.resolve = (spec) => (globalThis.__beep_lib ? globalThis.__beep_lib.resolveSync(String(spec), base, fs, isBuiltin) : spec);
  req.cache = {};
  return req;
}
export const builtinModules = ${JSON.stringify([...BUILTINS])};
export const isBuiltin = (s) => builtinModules.includes(String(s).replace(/^node:/, ""));
export default { ...(base.default ?? base), createRequire, builtinModules, isBuiltin };`;

/** The bare and built-in modules `code` requires with a plain string (require("x"), esbuild's __require("x")). */
export function requiredSpecs(code: string): string[] {
  const { masked, strings } = scan(code);
  const out = new Set<string>();
  for (const m of masked.matchAll(/(?<![.\w$])(?:__)?require\d*\s*\(\s*(["'])/g)) {
    const lit = strings.get(m.index + m[0].length - 1);
    if (lit && !/^\.{0,2}\//.test(lit.value)) out.add(lit.value);
  }
  return [...out];
}

/** node:util: esm.sh's (unenv), plus parseArgs from @pkgjs/parseargs (Node's own, published), which unenv lacks. */
export const UTIL_SHIM = String.raw`import * as base from "${ESM}/node/util.mjs";
import { parseArgs } from "${ESM}/@pkgjs/parseargs@0.11.0";
export * from "${ESM}/node/util.mjs";
// Node's own pattern for ANSI escapes.
const ansi = new RegExp("[\u001B\u009B][[\]()#;?]*(?:(?:(?:(?:;[-a-zA-Z\d\/\#&.:=?%@~_]+)*|[a-zA-Z\d]+(?:;[-a-zA-Z\d\/\#&.:=?%@~_]*)*)?(?:\u0007|\u001B\u005C|\u009C))|(?:(?:\d{1,4}(?:;\d{0,4})*)?[\dA-PR-TZcf-ntqry=><~]))", "g");
export const stripVTControlCharacters = (s) => String(s).replace(ansi, "");
// stdout isn't a terminal here, so styleText gives the text plain, as Node does for a pipe.
export const styleText = (format, text) => String(text);
export { parseArgs };
export default { ...(base.default ?? base), parseArgs, stripVTControlCharacters, styleText };`;

type Prepared = { job: Job; onFs: OnFs; notes: string[]; cleanup: () => void };

/**
 * Links code (a file, or -e code run in `where`) into a module for the Worker: imports point at esm.sh at the
 * lockfile's versions (or package.json's), workspace packages at their own files, node:fs at the shell's files.
 */
export async function prepareModule(
  code: string,
  file: string | null,
  args: string[],
  c: ShellCtx,
  env: CmdEnv,
  more: {
    builtins?: (url: (s: string) => string) => Record<string, string>;
    wrap?: (main: string) => string;
    project?: Project | null;
    bundle?: boolean;
    layout?: Layout;
    /** Where the bundle's files and bare imports come from instead (npx: a package's files from the CDN). */
    io?: Pick<BundleIo, "read" | "bare" | "runtimeImports">;
    /** Node modules taken from a package bundled for the run instead of esm.sh's shim (npx: node:stream). */
    nodeModules?: Record<string, NodeModule>;
  } = {},
): Promise<Prepared> {
  const texts = [code];
  const imported: Record<string, string> = {};
  const read = async (p: string) => {
    const t = await c.fs.readFile(p).catch(() => null);
    if (t !== null) {
      texts.push(t);
      imported[p] = t;
    }
    return t;
  };
  const urls: string[] = [];
  const cleanup = () => urls.forEach((u) => URL.revokeObjectURL(u));
  const where = file ? dirOf(file) : c.cwd;
  const fs = fsOf(c);
  try {
    const project = more.project !== undefined ? more.project : await loadProject(readFs(c), where).catch(() => null);
    const { deps } = await findDeps(where, (p) => c.fs.readFile(p).catch(() => null));
    const loader: Loader = {
      read, deps: { ...deps }, builtins: {},
      latest: (name) => servedVersion(env.fetch, name).then((r) => r.version, () => null),
      url: (s) => {
        const u = URL.createObjectURL(new Blob([s], { type: "text/javascript" }));
        urls.push(u);
        return u;
      },
      bare: project ? (s, from) => bareImport(readFs(c), project.layout, s, from) : undefined,
      transform: env.transform ?? stripTypes,
    };
    // node:fs is ours (nodefs.ts), and it fills in esm.sh's fs too, so packages that use fs get the shell's files.
    const fsUrl = loader.url(fsShim(`${ESM}/node/fs.mjs`));
    const shims = { fs: fsUrl, "fs/promises": loader.url(fsPromisesShim(fsUrl, `${ESM}/node/fs/promises.mjs`)) };
    for (const [spec, which] of Object.entries(FS_SPECS)) loader.builtins![spec] = shims[which];
    const cryptoUrl = loader.url(CRYPTO_SHIM);
    const utilUrl = loader.url(UTIL_SHIM);
    const moduleUrl = loader.url(moduleShim(fsUrl));
    loader.builtins!.module = loader.builtins!["node:module"] = moduleUrl;
    Object.assign(loader.builtins!, { crypto: cryptoUrl, "node:crypto": cryptoUrl, util: utilUrl, "node:util": utilUrl }, more.builtins?.(loader.url) ?? {});
    const entry = file ?? `${where === "/" ? "" : where}/[eval].mjs`;
    let main: string;
    for (const [name, m] of Object.entries(more.nodeModules ?? {})) {
      const r = await more.io?.bare?.(m.spec, m.from, "require-call");
      if (!r || typeof r === "string") continue;
      const esbuild = await (env.esbuild ?? loadEsbuild)();
      const b = await bundleForRun(esbuild, r.local, { ...more.io!, builtins: loader.builtins!, deps: loader.deps });
      const inner = loader.url((await requireHead(b.text, r.local, loader)) + b.text);
      loader.builtins![name] = loader.builtins![`node:${name}`] = loader.url(`import m from ${JSON.stringify(inner)};\nexport default m;\nexport const { ${m.names.join(", ")} } = m;`);
    }
    // npx: a module the program imports by a computed name (__beep_import): a URL to load, or a file bundled now.
    const runtimeImport = async (spec: string, from: string): Promise<{ url: string } | { text: string }> => {
      let s = spec.startsWith("file://") ? decodeURIComponent(new URL(spec).pathname) : spec.replace(/[?#].*$/, "");
      if (/^(\.{1,2}\/|\/)/.test(s)) s = join(dirOf(from), s);
      else {
        const bare = s.replace(/^node:/, "");
        const builtin = loader.builtins![s] ?? loader.builtins![bare] ?? (s.startsWith("node:") || BUILTINS.has(bare) ? `${ESM}/node/${bare}.mjs` : null);
        if (builtin) return { url: builtin };
        if (/^(https?:|data:|blob:)/.test(s)) return { url: s };
        const r = await more.io!.bare?.(s, from, "dynamic-import");
        if (r === false) throw Object.assign(new Error(`Cannot find package '${s}' imported from ${from}`), { code: "ERR_MODULE_NOT_FOUND" });
        if (typeof r === "string" || !r) return { url: r ?? remoteUrl(s, loader.deps)! };
        s = r.local;
      }
      const esbuild = await (env.esbuild ?? loadEsbuild)();
      try {
        const b = await bundleForRun(esbuild, s, { ...more.io!, builtins: loader.builtins!, deps: loader.deps });
        return { text: (await requireHead(b.text, s, loader)) + b.text };
      } catch (e) {
        throw Object.assign(new Error(`Cannot find module '${spec}' imported from ${from}: ${buildErrors(e)}`), { code: "ERR_MODULE_NOT_FOUND" });
      }
    };
    if (more.bundle) {
      // esbuild-wasm: local files in one module (types stripped, cycles fine), packages from esm.sh.
      const esbuild = await (env.esbuild ?? loadEsbuild)();
      let b;
      try {
        b = more.io
          ? await bundleForRun(esbuild, entry, { ...more.io, builtins: loader.builtins!, deps: loader.deps })
          : await bundleForRun(esbuild, entry, { read, bare: loader.bare, builtins: loader.builtins!, deps: loader.deps }, code);
      } catch (e) {
        throw new Error(buildErrors(e));
      }
      texts.push(b.text);
      main = loader.url((await requireHead(b.text, entry, loader)) + b.text);
    } else main = await link(code, entry, loader);
    if (more.wrap) main = loader.url(more.wrap(main));
    const notes = [...(loader.unpinned ?? [])].map(([name, v]) =>
      `node: ${name} isn't in package.json, so this loaded ${v ? `its latest version, ${name}@${v}` : "its latest version (esm.sh didn't say which)"}; npm install ${name} pins it`);
    const roots = [c.cwd, where, "/tmp", ...(project ? [project.root] : [])];
    const snap = await snapshot(fs, c.cwd, roots, imported, project ? TOOL_SNAP : undefined);
    // With a project, node_modules reads come from the CDN at the lockfile's versions (cdnfs.ts in workerlib).
    const layout = more.layout ?? project?.layout;
    const cdnSetup = layout
      ? `await import(${JSON.stringify(await libUrlOf(env))});\nglobalThis.__beep_cdn = new globalThis.__beep_lib.CdnFs(${JSON.stringify(layout)}, globalThis.__beep_lib.browserIo(), { auto: ${layout.source !== "package-lock.json"} });`
      : "";
    // Debugging aid: with /tmp/beep-trace present, every CDN request is printed to stderr.
    const trace = (await exists(c)("/tmp/beep-trace")) ? "globalThis.__beep_trace = true;\n" : "";
    const importHook = more.io?.runtimeImports ? `${RUNTIME_IMPORT}\n` : "";
    const pre = `${trace}${NODE_GLOBALS}\n${importHook}${cdnSetup}\nawait import(${JSON.stringify(fsUrl)});\nawait import(${JSON.stringify(moduleUrl)});\n${globalsFor(texts.join("\n") + (more.wrap ? "\nprocess" : ""), file ? [file, ...args] : args, c.cwd)}`;
    const onFs: OnFs = (op, a) => (op === "import" && more.io ? runtimeImport(String(a[0]), String(a[1])) : fsCall(fs, c.cwd, op, a));
    return { job: { pre, main, snap }, onFs, notes, cleanup };
  } catch (e) {
    cleanup();
    throw e;
  }
}

/**
 * __beep_import (bundle.ts's runtimeImports): the page says where a module imported by a computed name goes (its
 * built-in shim, an esm.sh URL) or bundles that file for this run (a config file, a plugin, the CLI's own lazy part).
 */
const RUNTIME_IMPORT = String.raw`globalThis.__beep_import = (from) => async (spec) => {
  // Held while it loads, so the run doesn't end in the gap (a module loading isn't a timer or a request).
  const hold = {};
  (globalThis.__beep_holds ??= new Set()).add(hold);
  try {
    const s = spec instanceof URL ? spec.href : String(spec);
    const r = await globalThis.__beep_fs("import", [s, from]);
    return await import(r.url ?? URL.createObjectURL(new Blob([r.text], { type: "text/javascript" })));
  } finally {
    globalThis.__beep_holds.delete(hold);
  }
};`;

/** Imports for what a bundle requires, registered for node:module's require (it can't load anything itself). */
async function requireHead(code: string, from: string, loader: Loader): Promise<string> {
  const lines: string[] = [];
  let i = 0;
  for (const spec of requiredSpecs(code)) {
    const bare = spec.replace(/^node:/, "");
    let url = loader.builtins?.[spec] ?? loader.builtins?.[bare] ?? (spec.startsWith("node:") || BUILTINS.has(bare) ? `${ESM}/node/${bare}.mjs` : null);
    if (!url) {
      const r = loader.bare ? await loader.bare(spec, from) : null;
      url = typeof r === "string" ? r : r ? null : remoteUrl(spec, loader.deps);
    }
    if (!url) continue;
    lines.push(`import * as __beep_req${i} from ${JSON.stringify(url)}; (globalThis.__beep_required ??= {})[${JSON.stringify(spec)}] = __beep_req${i};`);
    i++;
  }
  // esbuild's __require and bare require() in bundled CommonJS look for a global require.
  lines.push(`globalThis.require ??= (await import(${JSON.stringify(loader.builtins!.module)})).createRequire(${JSON.stringify(from)});`);
  return lines.join("\n") + "\n";
}

const withNotes = (r: Result, notes: string[]) => (notes.length ? { ...r, stderr: notes.join("\n") + "\n" + r.stderr } : r);

export async function node(argv: string[], c: ShellCtx, env: CmdEnv): Promise<Result> {
  const o = nodeArgs(argv);
  if (o.version) return say(NODE_VERSION);
  if (o.test) return nodeTest(o, c, env);
  let code = o.eval ?? (o.print !== undefined ? `console.log(${o.print})` : "");
  let file: string | null = null;
  if (!code && o.script && o.script !== "-") {
    file = c.fs.resolvePath(c.cwd, o.script);
    try {
      code = await c.fs.readFile(file);
    } catch {
      return fail(`node: cannot find module '${file}'`);
    }
  }
  if (!code && c.stdin) code = c.stdin;
  if (!code) return fail('usage: node -e "<code>" | node <file.js> | node --test [files]');
  if (!usesModules(code) && !/\b(process|Buffer)\b/.test(code) && !(file && TS_FILE.test(file))) return env.runJs({ code });
  let prep: Prepared;
  try {
    prep = await prepareModule(code, file, o.args, c, env, { bundle: Boolean(file && TS_FILE.test(file)) });
  } catch (e) {
    return fail(`node: ${(e as Error).message}`);
  }
  try {
    // Packages load over the network the first time, so modules get longer than plain code.
    return withNotes(await env.runJs(prep.job, 120_000, prep.onFs), prep.notes);
  } finally {
    prep.cleanup();
  }
}

// ── node --test ──────────────────────────────────────────────────────────

/** A glob (*, **, ?, {a,b}) as a regex over paths. */
export function globRe(glob: string): RegExp {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i]!;
    if (ch === "*" && glob[i + 1] === "*") {
      re += glob[i + 2] === "/" ? "(?:.*/)?" : ".*";
      i += glob[i + 2] === "/" ? 2 : 1;
    } else if (ch === "*") re += "[^/]*";
    else if (ch === "?") re += "[^/]";
    else if (ch === "{") {
      const end = glob.indexOf("}", i);
      re += "(?:" + glob.slice(i + 1, end).split(",").map((s) => s.replace(/[.+^$()|[\]\\]/g, "\\$&")).join("|") + ")";
      i = end;
    } else re += ch.replace(/[.+^$()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}

/** Node's default test files when none are named (type stripping on, so .ts too). */
export const TEST_GLOBS = ["**/*.test.{cjs,mjs,js,cts,mts,ts}", "**/*-test.{cjs,mjs,js,cts,mts,ts}", "**/*_test.{cjs,mjs,js,cts,mts,ts}", "**/test-*.{cjs,mjs,js,cts,mts,ts}", "**/test.{cjs,mjs,js,cts,mts,ts}", "**/test/**/*.{cjs,mjs,js,cts,mts,ts}"];

/** Every file under `dir` (relative paths), skipping node_modules and .git. */
export async function walkFiles(fs: FsLike, dir: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (d: string) => {
    for (const n of (await fs.readdir(d).catch(() => [] as string[])).sort()) {
      if (n === "node_modules" || n === ".git") continue;
      const p = d === "/" ? `/${n}` : `${d}/${n}`;
      const s = await fs.stat(p).catch(() => null);
      if (s?.isDirectory) await walk(p);
      else if (s) out.push(p.slice(dir.length + 1));
    }
  };
  await walk(dir);
  return out;
}

/** The files node --test runs: the ones named (globs expanded here if the shell left them), else Node's defaults. */
export async function testFiles(fs: FsLike, cwd: string, args: string[]): Promise<string[]> {
  const globs = args.length ? args : TEST_GLOBS;
  const literal = globs.filter((g) => !/[*?{]/.test(g));
  const patterns = globs.filter((g) => /[*?{]/.test(g)).map((g) => globRe(g.replace(/^\.\//, "")));
  const out = literal.map((p) => join(cwd, p));
  if (patterns.length) for (const rel of await walkFiles(fs, cwd)) if (patterns.some((re) => re.test(rel))) out.push(join(cwd, rel));
  return [...new Set(out)].sort();
}

const indent = (s: string, n: number) => s.split("\n").map((l) => " ".repeat(n) + l).join("\n");
const rel = (cwd: string, p: string) => (p.startsWith(cwd + "/") ? p.slice(cwd.length + 1) : p);

/** The module that runs one test file and prints its totals (testapi.ts's marker line) once every test is done. */
function testWrapper(main: string, name: string) {
  return `const name = ${JSON.stringify(name)};
let loadError = null;
try { await import(${JSON.stringify(main)}); } catch (e) { loadError = e; }
while (globalThis.__beep_holds && globalThis.__beep_holds.size) await new Promise((r) => setTimeout(r, 5));
const t = globalThis.__beep_testTotals ? globalThis.__beep_testTotals() : { tests: 0, suites: 0, pass: 0, fail: 0, cancelled: 0, skipped: 0, todo: 0, failures: [] };
if (loadError) { t.tests++; t.fail++; t.failures.push(name); console.log("✖ " + name + "\\n" + String(loadError && loadError.stack || loadError).split("\\n").slice(0, 8).map((l) => "  " + l).join("\\n")); }
console.log(${JSON.stringify(RESULT_MARK)} + JSON.stringify(t));`;
}

/** node --test: each file in its own Worker (like Node's process per file), one after another. */
export async function nodeTest(o: NodeOpts, c: ShellCtx, env: CmdEnv): Promise<Result> {
  const t0 = performance.now();
  const fs = fsOf(c);
  const files = await testFiles(fs, c.cwd, o.args);
  if (!files.length) return fail(`Could not find any test files matching ${o.args.join(" ") || "the default patterns"}`);
  const project = await loadProject(readFs(c), c.cwd).catch(() => null);
  let total: FileResult = emptyResult();
  const out: string[] = [];
  const err: string[] = [];
  for (const file of files) {
    const name = rel(c.cwd, file);
    const failed = (why: string) => {
      total = addResult(total, { ...emptyResult(), tests: 1, fail: 1, failures: [name] });
      out.push(`✖ ${name}\n${indent(why.trim(), 2)}`);
    };
    let code: string;
    try {
      code = await c.fs.readFile(file);
    } catch {
      failed(`Could not find '${file}'`);
      continue;
    }
    let prep: Prepared;
    try {
      prep = await prepareModule(code, file, [], c, env, {
        project,
        bundle: true,
        builtins: (url) => {
          const t = url(`globalThis.__beep_testFilter = ${JSON.stringify({ pattern: o.testPattern, only: o.testOnly })};\n${NODE_TEST_SRC}`);
          return { "node:test": t, test: t };
        },
        wrap: (main) => testWrapper(main, name),
      });
    } catch (e) {
      failed((e as Error).message);
      continue;
    }
    let r: Result;
    try {
      r = await env.runJs(prep.job, 120_000, prep.onFs);
    } finally {
      prep.cleanup();
    }
    const { text, result } = takeResult(r.stdout);
    if (text.trim()) out.push(text.trimEnd());
    if (r.stderr.trim()) err.push(r.stderr.trimEnd());
    if (!result) failed(r.stderr || `exited with code ${r.exitCode} before its tests finished`);
    else {
      total = addResult(total, result);
      if (r.exitCode && !result.fail) failed(`${name} exited with code ${r.exitCode} after its tests ran`);
    }
    if (prep.notes.length) err.push(...prep.notes);
  }
  out.push(footer(total, performance.now() - t0));
  if (total.failures.length) out.push(`\n✖ failing tests:\n\n${total.failures.map((f) => `✖ ${f}`).join("\n")}`);
  return { stdout: out.join("\n") + "\n", stderr: err.length ? err.join("\n") + "\n" : "", exitCode: total.fail ? 1 : 0 };
}

// ── tsc and npx ──────────────────────────────────────────────────────────

/** Runs generated tool code as a node program in the project (node_modules from the CDN). */
async function runScript_(script: string, c: ShellCtx, env: CmdEnv, project: Project | null, layout: Layout | undefined, ms = 10 * 60_000): Promise<Result> {
  let prep: Prepared;
  try {
    prep = await prepareModule(script, null, [], c, env, { project, layout });
  } catch (e) {
    return fail((e as Error).message);
  }
  // Debugging aid: /tmp/beep-trace holding a number of ms cuts the run short there (and turns on the trace).
  const cut = Number((await c.fs.readFile("/tmp/beep-trace").catch(() => "")).trim());
  try {
    return withNotes(await env.runJs(prep.job, cut > 0 ? cut : ms, prep.onFs), prep.notes);
  } finally {
    prep.cleanup();
  }
}

/** The project's copy of a package as Node would find it from cwd, or one pinned by npx -p name@version. */
function toolPackage(project: Project | null, cwd: string, name: string, pinned?: string): { layout: Layout; dir: string; version: string } | null {
  let layout = project?.layout;
  if (pinned) {
    const root = project?.root ?? cwd;
    const base = layout ?? { root, source: "package.json" as const, packages: {}, skipped: [], workspaces: [] };
    const dir = `${root === "/" ? "" : root}/node_modules/${name}`;
    layout = { ...base, packages: { ...base.packages, [dir]: { name, version: pinned } } };
    return { layout, dir, version: pinned };
  }
  const found = layout && findPkg(layout, cwd, name);
  return found && !found.pkg.link ? { layout: layout!, dir: found.dir, version: found.pkg.version } : null;
}

const NOT_INSTALLED = (name: string, bin: string) =>
  `${bin}: ${name} isn't in this project (package.json / package-lock.json). npm install -D ${name} pins it, or run npx -p ${name}@<version> ${bin} …`;

/** tsc: the project's own TypeScript (tsc.ts), with node_modules and lib files from the CDN. */
export async function tsc(args: string[], c: ShellCtx, env: CmdEnv, pinned?: string): Promise<Result> {
  const project = await loadProject(readFs(c), c.cwd).catch(() => null);
  const t = toolPackage(project, c.cwd, "typescript", pinned);
  if (!t) return fail(NOT_INSTALLED("typescript", "tsc"));
  const cache = tscCache(project?.root ?? c.cwd);
  // TypeScript picks Node's own system when it sees Node at load time; process.browser keeps it on the browser path.
  const script = `import fs from "node:fs";
const wasBrowser = process.browser;
process.browser = true;
const ts = (await import(${JSON.stringify(esmUrl("typescript", t.version))})).default;
process.browser = wasBrowser;
const lib = globalThis.__beep_lib, cdn = globalThis.__beep_cdn;
let last = [];
try { last = JSON.parse(await fs.promises.readFile(${JSON.stringify(cache)}, "utf8")); } catch {}
await lib.warm(cdn, last);
let buf = "";
const out = { write(s) { buf += s; const i = buf.lastIndexOf("\\n"); if (i >= 0) { process.stdout.write(buf.slice(0, i + 1)); buf = buf.slice(i + 1); } } };
const code = lib.runTsc(ts, lib.toolFs(fs, cdn), { cwd: ${JSON.stringify(c.cwd)}, args: ${JSON.stringify(args)}, tsDir: ${JSON.stringify(t.dir)}, out });
if (buf) process.stdout.write(buf);
try { await fs.promises.mkdir(${JSON.stringify(dirOf(cache))}, { recursive: true }); await fs.promises.writeFile(${JSON.stringify(cache)}, JSON.stringify(cdn.fetched())); } catch {}
process.exitCode = code;`;
  return runScript_(script, c, env, project, t.layout);
}

/** Where tsc remembers which CDN files a project's last run read, to fetch them side by side next time. */
export const tscCache = (root: string) => `/home/.cache/tsc-reads/${root.replace(/^\//, "").replace(/\//g, "__") || "root"}.json`;

/** npx's own options, the command and its arguments. */
export function npxArgs(argv: string[]) {
  const packages: string[] = [];
  let i = 0;
  for (; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "-p" || a === "--package") packages.push(argv[++i] ?? "");
    else if (a.startsWith("--package=")) packages.push(a.slice(10));
    else if (a === "-y" || a === "--yes" || a === "--no" || a === "--no-install" || a === "-q" || a === "--quiet") continue;
    else if (a === "-c" || a === "--call") return { packages, command: "", args: [], call: argv[i + 1] ?? "" };
    else break;
  }
  return { packages, command: argv[i] ?? "", args: argv.slice(i + 1), call: "" };
}

/** Commands whose package has another name. */
export const TOOL_PACKAGES: Record<string, string> = { tsc: "typescript", tsserver: "typescript" };

/**
 * Packages that need a native binary, and the WebAssembly build of the same version run instead: esbuild's CLI is
 * esbuild-wasm's (the same Go program, through gofs.ts), and rollup is @rollup/wasm-node, rollup's own build with its
 * native parser (@rollup/rollup-<platform>) as wasm; @rollup/browser is the same for code that runs in a page.
 */
export const WASM_SWAPS: [RegExp, string][] = [
  [/^esbuild$/, "esbuild-wasm"],
  [/^@esbuild\/[\w-]+$/, "esbuild-wasm"],
  [/^rollup$/, "@rollup/wasm-node"],
  [/^@rollup\/rollup-[\w-]+$/, "@rollup/wasm-node"],
];
export const wasmSwap = (name: string) => WASM_SWAPS.find(([re]) => re.test(name))?.[1] ?? null;

type Picked = { name: string; version: string; bin?: Record<string, string>; how: "lockfile" | "asked" | "latest" };

const exact = (v: string) => /^\d+\.\d+\.\d+(-[\w.]+)?$/.test(v);

/** npm's registry answer for a range (exact version), through jsDelivr. */
async function resolveVersion(env: CmdEnv, name: string, range: string): Promise<string | null> {
  if (exact(range)) return range;
  const get = env.fetch;
  const r = await get(resolveUrl(name, range || "latest")).then((x) => (x.ok ? x.json() : null), () => null);
  return (r as { version?: string } | null)?.version ?? null;
}

/** Which package (and version) `npx <command>` runs: -p's, command@version, the lockfile's, else npm's latest. */
async function pickPackage(a: ReturnType<typeof npxArgs>, project: Project | null, cwd: string, env: CmdEnv): Promise<Picked | string> {
  const [cmd, range] = splitSpec(a.command);
  const name = TOOL_PACKAGES[cmd] ?? cmd;
  if (a.packages.length) {
    const specs = a.packages.map(splitSpec);
    const [n, r] = specs.find(([x]) => x === name) ?? specs[0]!;
    const v = await resolveVersion(env, n, r);
    return v ? { name: n, version: v, how: "asked" } : `npx: ${n}${r ? "@" + r : ""} isn't on npm`;
  }
  if (range) {
    const v = await resolveVersion(env, name, range);
    return v ? { name, version: v, how: "asked" } : `npx: ${name}@${range} isn't on npm`;
  }
  if (project) {
    // Like npm: the bin in node_modules/.bin from here up (the nearest package with that bin), else one named so.
    const found = findPkg(project.layout, cwd, name);
    if (found && !found.pkg.link) return { ...found.pkg, how: "lockfile" };
    const base = (d: string) => `${d === "/" ? "" : d}/node_modules/`;
    for (const d of [cwd, project.root]) {
      const hit = Object.entries(project.layout.packages).find(([dir, p]) => !p.link && p.bin?.[cmd] && dir.startsWith(base(d)) && !dir.slice(base(d).length).includes("/node_modules/"));
      if (hit) return { ...hit[1], how: "lockfile" };
    }
  }
  const v = await resolveVersion(env, name, "latest");
  return v ? { name, version: v, how: "latest" } : `npx: ${name} isn't a package on npm`;
}

const latestNote = (p: Picked, project: Project | null) =>
  p.how === "latest" ? `npx: ${p.name} isn't in this project${project?.lock ? "'s package-lock.json" : ""}, so this ran its latest version, ${p.name}@${p.version}\n` : "";

/** npx <command>: tsc and esbuild through their own runners, any other package's bin in node, pinned like npm would. */
export async function npx(argv: string[], c: ShellCtx, env: CmdEnv): Promise<Result> {
  const a = npxArgs(argv);
  if (a.call) return c.exec ? c.exec(a.call, { cwd: c.cwd }) : fail("npx -c: this shell can't run lines here");
  if (!a.command) return fail("usage: npx [-p pkg@version] <command> [args]");
  const project = await loadProject(readFs(c), c.cwd).catch(() => null);
  const p = await pickPackage(a, project, c.cwd, env);
  if (typeof p === "string") return fail(p);
  const note = latestNote(p, project);
  const withNote = (r: Result) => (note ? { ...r, stderr: note + r.stderr } : r);
  const [cmd] = splitSpec(a.command);
  if (p.name === "typescript" && (cmd === "tsc" || cmd === "typescript")) return withNote(await tsc(a.args, c, env, p.how === "lockfile" ? undefined : p.version));
  const swap = wasmSwap(p.name);
  if (swap === "esbuild-wasm") return withNote(await esbuild(a.args, c, env, p.version));
  return withNote(await binRun(swap ? { name: swap, version: p.version, how: "asked" } : p, cmd, a.args, c, env, project));
}

// ── esbuild ──

/** esbuild: its real command line from esbuild-wasm (gofs.ts) at the project's esbuild version, else latest. */
export async function esbuild(args: string[], c: ShellCtx, env: CmdEnv, version?: string): Promise<Result> {
  const project = await loadProject(readFs(c), c.cwd).catch(() => null);
  let v = version ?? (project && findPkg(project.layout, c.cwd, "esbuild")?.pkg.version);
  let note = "";
  if (!v) {
    v = await resolveVersion(env, "esbuild", "latest");
    if (!v) return fail("esbuild: couldn't reach jsDelivr to find esbuild's latest version");
    note = `esbuild: esbuild isn't in this project, so this ran its latest version, esbuild@${v}\n`;
  }
  const base = `${JSDELIVR}/esbuild-wasm@${v}`;
  const script = `import fs from "node:fs";
const lib = globalThis.__beep_lib, cdn = globalThis.__beep_cdn ?? null;
const say = (m) => globalThis.__beep_trace && console.error("esbuild:", m, Math.round(performance.now()), "ms");
say("start");
const [wasmExec, wasm] = await Promise.all([fetch(${JSON.stringify(base + "/wasm_exec.js")}).then((r) => r.text()), fetch(${JSON.stringify(base + "/esbuild.wasm")}).then((r) => r.arrayBuffer())]);
// process is esbuild's own while it runs (gofs.ts): keep hold of the run's stdout and stderr.
const so = process.stdout, se = process.stderr;
const out = lib.lineWriter((s) => so.write(s)), err = lib.lineWriter((s) => se.write(s));
const writes = { writeFileSync: (p, d) => fs.writeFileSync(p, d), mkdirSync: (p) => fs.mkdirSync(p), unlinkSync: (p) => fs.unlinkSync(p), rmdirSync: (p) => fs.rmdirSync(p), renameSync: (a, b) => fs.renameSync(a, b) };
say("fetched " + wasm.byteLength);
const code = await lib.runEsbuild({ wasmExec, wasm: new Uint8Array(wasm), args: ${JSON.stringify(args)}, cwd: ${JSON.stringify(c.cwd)}, files: lib.toolFs(fs, cdn), writes, out: { stdout: out.write, stderr: err.write } });
out.end(); err.end();
process.exitCode = code;`;
  const r = await runScript_(script, c, env, project, project?.layout ?? { root: c.cwd, source: "none", packages: {}, skipped: [], workspaces: [] });
  return note ? { ...r, stderr: note + r.stderr } : r;
}

// ── any other bin ──

/** Packages that only install on another OS (npm skips them on Linux): never fetched for a package npx adds. */
const NOT_HERE = new Set(["fsevents"]);

/** A Node module from a package (`spec`, resolved from `from`) and the names it exports. */
export type NodeModule = { spec: string; from: string; names: string[] };

/**
 * Where npx's tools get node:events and node:stream: the packages that port Node's own (function-style classes that
 * subclasses can call, PassThrough, …), bundled for the run, where unenv's shims fall short. Events first: streams use it.
 */
const NODE_PKG_ROOT = "/__node";
const NODE_PKGS: Record<string, { pkg: string; version: string; names: string[] }> = {
  events: { pkg: "events", version: "3.3.0", names: ["EventEmitter", "once", "on", "defaultMaxListeners", "getEventListeners", "setMaxListeners", "errorMonitor", "captureRejectionSymbol", "listenerCount"] },
  stream: { pkg: "readable-stream", version: "4.7.0", names: ["Stream", "Readable", "Writable", "Duplex", "Transform", "PassThrough", "pipeline", "finished", "addAbortSignal", "compose", "promises", "destroy", "isReadable", "isErrored", "isDisturbed", "duplexPair"] },
};

/**
 * A package's bin, run by node the way Node runs it from node_modules/.bin: the package's own published files from
 * jsDelivr at the picked version, bundled with every file they import (esbuild-wasm, CommonJS and ESM both), its
 * dependencies the same way at the lockfile's versions. Node's own modules are the shell's shims.
 */
async function binRun(p: Picked, cmd: string, args: string[], c: ShellCtx, env: CmdEnv, project: Project | null): Promise<Result> {
  const root = project?.root ?? c.cwd;
  let layout: Layout = project?.layout ?? { root, source: "none", packages: {}, skipped: [], workspaces: [] };
  let dir = p.how === "lockfile" ? findPkg(layout, c.cwd, p.name)?.dir : undefined;
  if (!dir) {
    // Not in the tree (asked for, or latest): at the top, as npx's own cache would put it; its deps resolve to latest.
    dir = `${root === "/" ? "" : root}/node_modules/${p.name}`;
    layout = { ...layout, packages: { ...layout.packages, [dir]: { name: p.name, version: p.version } } };
  }
  const get = env.fetch;
  const io = { get: async (url: string) => get(url).then(async (r) => ({ status: r.status, body: new Uint8Array(await r.arrayBuffer()) }), () => null) };
  const cdn = new CdnFs(layout, io, { auto: true });
  const text = (b: Uint8Array | null) => (b ? new TextDecoder().decode(b) : null);
  const pkgJson = JSON.parse(text(await cdn.readFile(`${dir}/package.json`).catch(() => null)) ?? "null") as { bin?: string | Record<string, string> } | null;
  if (!pkgJson) return fail(`npx: couldn't read ${p.name}@${p.version}'s package.json from jsDelivr`);
  const b = pkgJson.bin;
  const bin = typeof b === "string" ? b : (b?.[cmd] ?? (b && Object.keys(b).length === 1 ? Object.values(b)[0] : undefined));
  if (!bin) return fail(`npx: ${p.name}@${p.version} has no bin named ${cmd}${b && typeof b === "object" ? ` (it has ${Object.keys(b).join(", ")})` : ""}`);
  const entry = join(dir, bin);
  const fromCdn = (q: string) => cdn.covers(q) && !cdn.redirect(q);
  const resolveFs = {
    isFile: async (q: string) => (fromCdn(q) ? (await cdn.stat(q).catch(() => null))?.dir === false : exists(c)(q)),
    isDir: async (q: string) => (fromCdn(q) ? (await cdn.stat(q).catch(() => null))?.dir === true : false),
    readJson: async (q: string) => {
      try {
        return JSON.parse((fromCdn(q) ? text(await cdn.readFile(q)) : await c.fs.readFile(q)) ?? "null");
      } catch {
        return null;
      }
    },
  };
  // Node's streams and events as the packages that port them (function-style classes, like Node's), not unenv's.
  for (const m of Object.values(NODE_PKGS)) cdn.adopt(m.pkg, m.version, NODE_PKG_ROOT);
  const nodeModules = Object.fromEntries(Object.entries(NODE_PKGS).map(([k, m]) => [k, { spec: m.pkg, from: `${NODE_PKG_ROOT}/index.js`, names: m.names }]));
  const io2 = {
    runtimeImports: true,
    read: async (q: string) => (fromCdn(q) ? text(await cdn.readFile(q).catch(() => null)) : c.fs.readFile(cdn.covers(q) ? (cdn.redirect(q) ?? q) : q).catch(() => null)),
    bare: async (spec: string, from: string, kind?: string): Promise<string | { local: string } | false | null> => {
      const [name, sub] = splitName(spec);
      // A native build for another OS or CPU that npm left out (fsevents, …): not installed, as in Node here.
      if (cdn.layout.skipped.some((x) => x.name === name) || NOT_HERE.has(name)) return false;
      const swap = wasmSwap(name);
      let found = findPkg(cdn.layout, dirOf(from), name);
      if (swap && found) {
        // The wasm build at the same version, beside it.
        const at = dirOf(found.dir.slice(0, found.dir.lastIndexOf("/node_modules/") + 13));
        cdn.adopt(swap, found.pkg.version, at);
        found = findPkg(cdn.layout, `${at}/x`, swap);
      }
      if (!found) {
        // Not in the tree (a package npx fetched itself): its dependency at npm's latest, like a fresh install.
        const v = await resolveVersion(env, name, "latest");
        if (!v) return null;
        cdn.adopt(name, v, from.startsWith(NODE_PKG_ROOT + "/") ? NODE_PKG_ROOT : root);
        found = findPkg(cdn.layout, dirOf(from), name);
        if (!found) return null;
      }
      if (found.pkg.link) return { local: await workspaceEntry(readFs(c), found.pkg.link, sub) };
      const conditions = kind === "require-call" || kind === "require-resolve" ? ["node", "require", "default"] : ["node", "import", "default"];
      // Node itself: exports, else main (it never reads module).
      const f = await inPackage(resolveFs, found.dir, sub, { ...NODE, mainFields: ["main"], conditions });
      return f ? { local: f } : null;
    },
  };
  let prep: Prepared;
  try {
    prep = await prepareModule("", entry, args, c, env, { project, layout: cdn.layout, bundle: true, io: io2, nodeModules });
  } catch (e) {
    return fail(`npx: ${p.name}@${p.version}: ${(e as Error).message}`);
  }
  try {
    return withNotes(await env.runJs(prep.job, 10 * 60_000, prep.onFs), prep.notes);
  } finally {
    prep.cleanup();
  }
}

// ── npm ──────────────────────────────────────────────────────────────────

const VERBS: Record<string, string> = {
  i: "install", install: "install", add: "install", in: "install", isntall: "install",
  ci: "ci", "clean-install": "ci", "install-clean": "ci",
  uninstall: "uninstall", un: "uninstall", remove: "uninstall", rm: "uninstall", r: "uninstall",
  ls: "ls", list: "ls",
  run: "run", "run-script": "run", rum: "run", urn: "run",
  test: "test", t: "test", tst: "test", start: "start", stop: "stop", restart: "restart",
};

/** npm's options this handles, pulled out of argv: -w/--workspace, -D, --save-dev; the rest stays in order. */
export function npmArgs(argv: string[]) {
  const workspaces: string[] = [];
  let all = false;
  let dev = false;
  const rest: string[] = [];
  let passthrough: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--") {
      passthrough = argv.slice(i + 1);
      break;
    }
    if (a === "-w" || a === "--workspace") workspaces.push(argv[++i] ?? "");
    else if (a.startsWith("--workspace=")) workspaces.push(a.slice(12));
    else if (a === "-ws" || a === "--workspaces") all = true;
    else if (a === "-D" || a === "--save-dev") dev = true;
    else if (/^--(silent|quiet|no-audit|no-fund|yes|ignore-scripts|prefer-offline|no-save|legacy-peer-deps|if-present)$/.test(a) || a === "-s" || a === "-y" || a === "-q") rest.push(a);
    else rest.push(a);
  }
  return { workspaces, all, dev, rest, passthrough };
}

/** The workspace folders package.json's `workspaces` globs name (packages/*, apps/*, evals). */
export async function workspaceDirs(fs: FsLike, root: string, pkg: Record<string, unknown>): Promise<string[]> {
  const raw = pkg.workspaces;
  const globs = Array.isArray(raw) ? raw : raw && typeof raw === "object" && Array.isArray((raw as { packages?: unknown }).packages) ? (raw as { packages: string[] }).packages : [];
  const out: string[] = [];
  for (const g of globs as string[]) {
    const re = globRe(g.replace(/^\.\//, "").replace(/\/$/, ""));
    const parts = g.split("/");
    const fixed = parts.findIndex((p) => /[*?{]/.test(p));
    const base = fixed < 0 ? g : parts.slice(0, fixed).join("/");
    const walk = async (d: string, depth: number): Promise<void> => {
      const r = rel(root, d);
      if (re.test(r) && (await fs.exists(`${d}/package.json`))) out.push(d);
      if (depth > 3) return;
      for (const n of await fs.readdir(d).catch(() => [] as string[])) {
        if (n === "node_modules" || n === ".git") continue;
        const p = `${d}/${n}`;
        if ((await fs.stat(p).catch(() => null))?.isDirectory) await walk(p, depth + 1);
      }
    };
    if (fixed < 0) {
      if (await fs.exists(join(root, `${g}/package.json`))) out.push(join(root, g));
    } else await walk(join(root, base), 0);
  }
  return [...new Set(out)];
}

const readJson = async (c: ShellCtx, p: string): Promise<Record<string, unknown> | null> => {
  try {
    return JSON.parse(await c.fs.readFile(p));
  } catch {
    return null;
  }
};

/** Runs one package.json script (with its pre and post scripts) through the shell, the way npm run does. */
async function runScript(c: ShellCtx, dir: string, pkg: Record<string, unknown>, name: string, extra: string[], silent: boolean, ifPresent: boolean): Promise<Result> {
  const scripts = (pkg.scripts ?? {}) as Record<string, string>;
  if (!(name in scripts)) {
    if (ifPresent) return say("");
    if (name === "start" && !scripts.start) return fail(`npm error Missing script: "start"`);
    return fail(`npm error Missing script: "${name}"\nnpm error\nnpm error To see a list of scripts, run:\nnpm error   npm run`);
  }
  if (!c.exec) return fail("npm: this shell can't run scripts here");
  const id = pkg.version ? `${pkg.name}@${pkg.version} ` : "";
  const quote = (a: string) => (/^[\w./=:@%+,-]+$/.test(a) ? a : `'${a.replace(/'/g, `'\\''`)}'`);
  let stdout = "";
  let stderr = "";
  for (const step of [`pre${name}`, name, `post${name}`]) {
    if (!(step in scripts)) continue;
    const line = step === name && extra.length ? `${scripts[step]} ${extra.map(quote).join(" ")}` : scripts[step]!;
    if (!silent) stdout += `\n> ${id}${step}\n> ${line}\n\n`;
    const env = { npm_lifecycle_event: step, npm_package_name: String(pkg.name ?? ""), npm_package_version: String(pkg.version ?? ""), INIT_CWD: c.cwd, npm_command: name === "test" ? "test" : "run-script" };
    const r = await c.exec(line, { cwd: dir, env });
    stdout += r.stdout;
    stderr += r.stderr;
    if (r.exitCode) {
      if (!silent) stderr += `npm error Lifecycle script \`${step}\` failed with error:\nnpm error code ${r.exitCode}\nnpm error path ${dir}\nnpm error command failed\nnpm error command sh -c ${line}\n`;
      return { stdout, stderr, exitCode: r.exitCode };
    }
  }
  return { stdout, stderr, exitCode: 0 };
}

const HELP_LINE = "npm: install, ci, uninstall, ls, run <script>, test, start (npm --help for more)";

export async function npm(argv: string[], c: ShellCtx, env: CmdEnv, help: string): Promise<Result> {
  const a = npmArgs(argv);
  const [sub = "", ...words] = a.rest;
  const verb = VERBS[sub];
  if (!verb) return fail(sub ? `npm ${sub}: not here. ${help.trim()}` : help.trim());
  const fs = fsOf(c);
  const project = await loadProject(readFs(c), c.cwd).catch(() => null);
  const silent = words.includes("--silent") || words.includes("-s") || words.includes("-q");
  const ifPresent = words.includes("--if-present");
  const names = words.filter((w) => !w.startsWith("-"));

  // Which package.json(s): -w names a workspace (by name or folder), -ws all of them, else the nearest one.
  const targets: { dir: string; pkg: Record<string, unknown> }[] = [];
  if ((a.workspaces.length || a.all) && project) {
    const dirs = await workspaceDirs(fs, project.root, project.pkg);
    const pkgs = await Promise.all(dirs.map(async (dir) => ({ dir, pkg: (await readJson(c, `${dir}/package.json`)) ?? {} })));
    if (a.all) targets.push(...pkgs);
    for (const w of a.workspaces) {
      const hit = pkgs.find((p) => p.pkg.name === w || p.dir === join(project.root, w) || p.dir === join(c.cwd, w));
      if (!hit) return fail(`npm error No workspaces found:\nnpm error   --workspace=${w}`);
      targets.push(hit);
    }
  } else {
    const found = await findDeps(c.cwd, (p) => c.fs.readFile(p).catch(() => null));
    if (found.path) targets.push({ dir: dirOf(found.path), pkg: (await readJson(c, found.path)) ?? {} });
  }

  if (verb === "run" || verb === "test" || verb === "start" || verb === "stop" || verb === "restart") {
    if (!targets.length) return fail(`npm error code ENOENT\nnpm error enoent Could not read package.json in ${c.cwd}`);
    if (verb === "run" && !names.length) {
      const t = targets[0]!;
      const scripts = Object.entries((t.pkg.scripts ?? {}) as Record<string, string>);
      return say(scripts.length ? `Scripts available in ${t.pkg.name ?? t.dir} via \`npm run-script\`:\n${scripts.map(([k, v]) => `  ${k}\n    ${v}`).join("\n")}` : "");
    }
    const script = verb === "run" ? names[0]! : verb;
    const extra = [...(verb === "run" ? names.slice(1) : names), ...a.passthrough];
    let all: Result = { stdout: "", stderr: "", exitCode: 0 };
    for (const t of targets) {
      const r = await runScript(c, t.dir, t.pkg, script, extra, silent, ifPresent);
      all = { stdout: all.stdout + r.stdout, stderr: all.stderr + r.stderr, exitCode: r.exitCode || all.exitCode };
      if (r.exitCode) break;
    }
    return all;
  }

  if (verb === "ls") {
    if (project?.lock) {
      const s = summary(project.layout);
      return say(`${project.root} (${project.layout.source})\n${s.top.join("\n") || "(no dependencies)"}\n${s.count} packages in the tree, ${s.links} workspace links`);
    }
    const found = await findDeps(c.cwd, (p) => c.fs.readFile(p).catch(() => null));
    return say(`${found.path ?? "no package.json"}\n${Object.entries(found.deps).map(([n, r]) => `${n}@${r}`).join("\n") || "(no dependencies)"}`);
  }

  if (verb === "ci" || (verb === "install" && !names.length)) return install(c, env, project, verb === "ci");
  if (verb === "install") return add(c, env, names, a.dev);
  return remove(c, names);
}

/** npm ci / npm install with no names: nothing downloads; the versions to use are pinned and printed. */
async function install(c: ShellCtx, env: CmdEnv, project: Project | null, ci: boolean): Promise<Result> {
  const t0 = performance.now();
  if (!project) return fail(`npm error code ENOENT\nnpm error enoent Could not read package.json in ${c.cwd}`);
  const secs = () => `${Math.max(1, Math.round((performance.now() - t0) / 1000))}s`;
  if (project.lock) {
    const s = summary(project.layout);
    const skipped = project.layout.skipped;
    const lines = [
      `added ${s.count} packages from ${rel(c.cwd, project.lock)} in ${secs()} (nothing downloaded: tools read each package from cdn.jsdelivr.net and esm.sh at these exact versions when they need it)`,
      `top level: ${s.top.join(", ") || "(none)"}`,
    ];
    if (s.links) lines.push(`${s.links} workspace links`);
    if (skipped.length) lines.push(`left out ${skipped.length} packages that can't run in a browser: ${[...new Set(skipped.map((k) => `${k.name} (${k.why})`))].slice(0, 6).join(", ")}${skipped.length > 6 ? ", …" : ""}`);
    return say(lines.join("\n"));
  }
  if (ci) return fail("npm error code EUSAGE\nnpm error The `npm ci` command can only install with an existing package-lock.json or\nnpm error npm-shrinkwrap.json with lockfileVersion >= 1. Run an install with npm@5 or\nnpm error later to generate a package-lock.json file, then try again.");
  // No lockfile: every range in package.json → the exact version jsDelivr resolves it to, kept in the pins cache.
  const want = wanted(project.pkg);
  const pins: Record<string, string> = {};
  const bad: string[] = [];
  await Promise.all(Object.entries(want).map(async ([name, range]) => {
    if (/^(file|link|workspace|git|https?):/.test(range)) return void bad.push(`${name} (${range})`);
    try {
      const r = await env.fetch(resolveUrl(name, range));
      const v = r.ok ? ((await r.json()) as { version?: string | null }).version : null;
      if (v) pins[name] = v;
      else bad.push(`${name}@${range}`);
    } catch {
      bad.push(`${name}@${range} (CDN unreachable)`);
    }
  }));
  const file = pinsFile(project.root);
  await mkdirp(c, dirOf(file));
  await c.fs.writeFile(file, JSON.stringify(Object.fromEntries(Object.entries(pins).sort()), null, 2) + "\n");
  const lines = [
    `pinned ${Object.keys(pins).length} packages from package.json in ${secs()} (no package-lock.json; nothing downloaded):`,
    ...Object.entries(pins).sort().map(([n, v]) => `  ${n}@${v}${want[n] !== v ? ` (${want[n]})` : ""}`),
    `kept in ${file}. Their own dependencies get their latest version the first time something needs them.`,
  ];
  if (bad.length) lines.push(`couldn't pin: ${bad.join(", ")}`);
  return { stdout: lines.join("\n") + "\n", stderr: "", exitCode: bad.length ? 1 : 0 };
}

async function mkdirp(c: ShellCtx, dir: string) {
  const fs = fsOf(c);
  await fs.mkdir(dir, { recursive: true }).catch(() => {});
}

/** npm install <pkg>…: the exact version esm.sh serves for each range, saved in package.json. */
async function add(c: ShellCtx, env: CmdEnv, names: string[], dev: boolean): Promise<Result> {
  const found = await findDeps(c.cwd, (p) => c.fs.readFile(p).catch(() => null));
  let pkg: Record<string, unknown> = {};
  if (found.path) {
    const j = await readJson(c, found.path);
    if (!j) return fail(`npm: ${found.path} isn't valid JSON`);
    pkg = j;
  }
  const path = found.path ?? c.fs.resolvePath(c.cwd, "package.json");
  if (!found.path) pkg = { name: c.cwd.split("/").pop() || "app", private: true, type: "module" };
  const field = dev ? "devDependencies" : "dependencies";
  const lines: string[] = [];
  for (const spec of names) {
    const [name, range] = splitSpec(spec);
    if (/^(file|link|workspace|git|https?):/.test(range)) return fail(`npm: ${spec}: only registry packages (esm.sh) work here`);
    let served: { status: number; version: string | null };
    try {
      served = await servedVersion(env.fetch, name, range);
    } catch {
      return fail(`npm: couldn't reach esm.sh for ${spec}`);
    }
    if (served.status >= 400) return fail(`npm: ${spec} isn't on npm (esm.sh said HTTP ${served.status})`);
    if (!served.version) return fail(`npm: esm.sh didn't say which version of ${spec} it serves, so there's nothing exact to pin`);
    const save = served.version;
    for (const k of ["dependencies", "devDependencies"]) if (k !== field) delete (pkg[k] as Record<string, string> | undefined)?.[name];
    const into = (pkg[field] as Record<string, string> | undefined) ?? {};
    into[name] = save;
    pkg[field] = Object.fromEntries(Object.entries(into).sort(([x], [y]) => x.localeCompare(y)));
    lines.push(`added ${name}@${save}${range && range !== save ? ` (what ${range} gives today)` : ""}`);
  }
  for (const k of ["dependencies", "devDependencies"]) if (pkg[k] && !Object.keys(pkg[k] as object).length) delete pkg[k];
  await c.fs.writeFile(path, JSON.stringify(pkg, null, 2) + "\n");
  const lock = (await exists(c)(join(dirOf(path), "package-lock.json"))) ? `\npackage-lock.json wasn't changed; packages it doesn't have load at the version in package.json` : "";
  return say(`${lines.join("\n")}\nwrote ${path} (nothing downloaded; node loads these from esm.sh)${lock}`);
}

async function remove(c: ShellCtx, names: string[]): Promise<Result> {
  if (!names.length) return fail("usage: npm uninstall <name> …");
  const found = await findDeps(c.cwd, (p) => c.fs.readFile(p).catch(() => null));
  if (!found.path) return fail("npm: no package.json here");
  const pkg = await readJson(c, found.path);
  if (!pkg) return fail(`npm: ${found.path} isn't valid JSON`);
  const lines: string[] = [];
  for (const spec of names) {
    const [name] = splitSpec(spec);
    let had = false;
    for (const k of ["dependencies", "devDependencies"]) {
      const d = pkg[k] as Record<string, string> | undefined;
      if (d && name in d) {
        delete d[name];
        had = true;
      }
    }
    lines.push(had ? `removed ${name}` : `${name} wasn't in ${found.path}`);
  }
  for (const k of ["dependencies", "devDependencies"]) if (pkg[k] && !Object.keys(pkg[k] as object).length) delete pkg[k];
  await c.fs.writeFile(found.path, JSON.stringify(pkg, null, 2) + "\n");
  return say(lines.join("\n"));
}

export { BUILTINS, HELP_LINE };
