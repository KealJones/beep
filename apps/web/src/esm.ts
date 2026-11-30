/**
 * The pretend node/npm's module loading: bare imports come from esm.sh, Node's own modules from esm.sh's browser
 * versions of them (/node/<name>.mjs), and ./relative imports from the shell's files. Nothing is installed; `npm install`
 * only writes the version into package.json, and node reads it from there.
 */

export const ESM = "https://esm.sh";

/** Node's built-in modules, which esm.sh serves as /node/<name>.mjs (its fs is a stub that throws; node uses nodefs.ts's instead). */
export const BUILTINS = new Set(
  ("assert assert/strict async_hooks buffer child_process console constants crypto dgram diagnostics_channel dns events fs " +
    "fs/promises http http2 https module net os path path/posix path/win32 perf_hooks process punycode querystring readline " +
    "stream stream/promises stream/web string_decoder timers timers/promises tty url util util/types vm worker_threads zlib").split(" "),
);

export type Deps = Record<string, string>;

/** The package name and the rest of a bare specifier: `@a/b/c` → [`@a/b`, `/c`], `lodash/fp` → [`lodash`, `/fp`]. */
export function splitBare(spec: string): [string, string] {
  const parts = spec.split("/");
  const n = spec.startsWith("@") ? 2 : 1;
  return [parts.slice(0, n).join("/"), parts.length > n ? "/" + parts.slice(n).join("/") : ""];
}

/** Where a non-relative specifier loads from, or null when it's relative (./, ../, /). */
export function remoteUrl(spec: string, deps: Deps = {}): string | null {
  if (/^(https?:|data:|blob:)/.test(spec)) return spec;
  if (/^(\.{1,2}\/|\/)/.test(spec) || spec === "." || spec === "..") return null;
  const bare = spec.replace(/^node:/, "");
  if (spec.startsWith("node:") || BUILTINS.has(bare)) return `${ESM}/node/${bare}.mjs`;
  const [name, rest] = splitBare(spec);
  const range = deps[name];
  return `${ESM}/${name}${range && !/^(file|link|workspace|git|https?):/.test(range) ? "@" + range : ""}${rest}`;
}

// `from "x"`, `import "x"`, `import("x")`: the string is group 3. require("x") is group 5.
const SPEC = /(\bfrom\s*|\bimport\s*\(?\s*)(["'])([^"'\n]+)\2|\brequire\s*\(\s*(["'])([^"'\n]+)\4\s*\)/g;
const MODULE_SYNTAX = /(^|[\n;])\s*(import\s*[\w*{"'(]|export\s)|\brequire\s*\(\s*["']|\bimport\s*\(/;

/** Whether code needs the module loader (it imports, exports or requires something). */
export const usesModules = (code: string) => MODULE_SYNTAX.test(code);

export type Loader = {
  /** The file's text, or null when it isn't there. */
  read(path: string): Promise<string | null>;
  /** Makes a URL a module can be imported from (a blob: URL in the page). */
  url(source: string): string;
  deps: Deps;
  /** Modules served from here instead of esm.sh, by exact specifier (`fs`, `node:fs`, …): node's fs (nodefs.ts). */
  builtins?: Record<string, string>;
};

const dirOf = (p: string) => p.slice(0, p.lastIndexOf("/")) || "/";
function join(dir: string, rel: string) {
  const out: string[] = [];
  for (const part of (rel.startsWith("/") ? rel : `${dir}/${rel}`).split("/")) {
    if (part === "..") out.pop();
    else if (part && part !== ".") out.push(part);
  }
  return "/" + out.join("/");
}

/**
 * Turns `code` (the file at `path`, or inline code run in its folder) into a module URL with every import pointing
 * somewhere a browser can load. require() of a package works by importing it up front. Throws for a missing file.
 */
export async function link(code: string, path: string, loader: Loader, seen = new Map<string, string | null>()): Promise<string> {
  const dir = dirOf(path);
  const local = new Map<string, string>();
  const required = new Map<string, string>();
  const found = async (spec: string) => {
    const base = join(dir, spec);
    for (const p of [base, `${base}.js`, `${base}.mjs`, `${base}.cjs`, `${base}.json`, `${base}/index.js`, `${base}/index.mjs`]) {
      const text = await loader.read(p);
      if (text !== null) return { p, text };
    }
    throw new Error(`Cannot find module '${spec}' imported from ${path}`);
  };
  const resolveLocal = async (spec: string) => {
    if (local.has(spec)) return local.get(spec)!;
    const { p, text } = await found(spec);
    if (seen.has(p) && seen.get(p) === null) throw new Error(`${p}: circular imports aren't supported here`);
    let url = seen.get(p);
    if (!url) {
      seen.set(p, null);
      url = p.endsWith(".json") ? loader.url(`export default ${text.trim() || "null"};`) : await link(text, p, loader, seen);
      seen.set(p, url);
    }
    local.set(spec, url);
    return url;
  };
  const remote = (spec: string) => loader.builtins?.[spec] ?? remoteUrl(spec, loader.deps);
  const where = async (spec: string) => remote(spec) ?? (await resolveLocal(spec));

  // Resolve first (async), then rewrite (sync).
  for (const m of code.matchAll(SPEC)) {
    const spec = m[3] ?? m[5]!;
    const url = await where(spec);
    if (m[5]) required.set(spec, url);
  }
  let body = code.replace(SPEC, (all, kw, q, spec, _q, req) => {
    if (req) return all; // require("x") stays; the shim below answers it
    return `${kw}${q}${remote(spec) ?? local.get(spec)}${q}`;
  });
  // A leading #! line isn't JavaScript.
  body = body.replace(/^#!.*/, "");
  const head: string[] = [];
  if (required.size) {
    const names: string[] = [];
    [...required].forEach(([spec, url], i) => {
      head.push(`import * as __beep_r${i} from ${JSON.stringify(url)};`);
      names.push(`${JSON.stringify(spec)}: __beep_r${i}`);
    });
    head.push(
      `const require = ((m) => (s) => { if (!(s in m)) throw new Error("Cannot find module '" + s + "'"); return "default" in m[s] ? m[s].default : m[s]; })({${names.join(", ")}});`,
    );
  }
  if (/\b(module\.exports|exports\.\w+\s*=)/.test(body) && !/\bexport\s/.test(body)) {
    head.push("const module = { exports: {} }; let exports = module.exports;");
    body += "\nexport default module.exports;";
  }
  return loader.url(head.join("\n") + (head.length ? "\n" : "") + body);
}

/** The code that sets up Node's globals (process, Buffer) before the program runs, for code that uses them. */
export function globalsFor(code: string, argv: string[], cwd = "/"): string {
  const out: string[] = [];
  if (/\bprocess\b/.test(code))
    out.push(
      `const { default: p } = await import("${ESM}/node/process.mjs");`,
      `self.process = p; p.argv = ${JSON.stringify(["node", ...argv])}; p.env = {}; p.cwd = () => ${JSON.stringify(cwd)}; p.exit = (c = 0) => { throw Object.assign(new Error("process.exit(" + c + ")"), { exitCode: c, isExit: true }); };`,
      `p.stdout.write = (s) => (console.log(String(s).replace(/\\n$/, "")), true); p.stderr.write = (s) => (console.error(String(s).replace(/\\n$/, "")), true);`,
    );
  if (/\bBuffer\b/.test(code)) out.push(`self.Buffer ??= (await import("${ESM}/node/buffer.mjs")).Buffer;`);
  return out.join("\n");
}

/** The nearest package.json's dependencies (and devDependencies) going up from `dir`. */
export async function findDeps(dir: string, read: (p: string) => Promise<string | null>): Promise<{ path: string | null; deps: Deps }> {
  for (let d = dir; ; d = dirOf(d)) {
    const p = d === "/" ? "/package.json" : `${d}/package.json`;
    const text = await read(p);
    if (text !== null) {
      try {
        const j = JSON.parse(text);
        return { path: p, deps: { ...j.devDependencies, ...j.dependencies } };
      } catch {
        return { path: p, deps: {} };
      }
    }
    if (d === "/") return { path: null, deps: {} };
  }
}

/** `name@range` → [name, range or ""]; works for scoped names. */
export function splitSpec(s: string): [string, string] {
  const at = s.indexOf("@", 1);
  return at < 0 ? [s, ""] : [s.slice(0, at), s.slice(at + 1)];
}

/** The version esm.sh picked, from the comment on the first line of its answer (`/* esm.sh - lodash@4.18.1 *\/`). */
export function pickedVersion(body: string): string | null {
  const m = /esm\.sh - ((?:@[^/\s]+\/)?[^@\s]+)@([^\s*/]+)/.exec(body.slice(0, 300));
  return m ? m[2]! : null;
}
