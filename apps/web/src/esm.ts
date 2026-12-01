/**
 * The pretend node/npm's module loading: bare imports come from esm.sh, Node's own modules from esm.sh's browser
 * versions of them (/node/<name>.mjs), and ./relative imports from the shell's files. Nothing is installed; `npm install`
 * only writes the exact version esm.sh serves into package.json, and node loads that version.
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

const WORD = /[\w$]/;
// After one of these words (or punctuation other than ) ] }), a `/` starts a regex rather than a division.
const BEFORE_REGEX = new Set("return typeof instanceof in of new delete void throw case do else yield await".split(" "));

/** A string literal in the code: where it starts (its opening quote) and ends (after its closing quote), and its text. */
export type Literal = { start: number; end: number; value: string };

/**
 * One pass over JavaScript that tells code from text. `masked` is the code with comments, string and template text and
 * regex literals blanked to spaces (same length, line breaks kept, quotes kept), so a search over it only sees real code;
 * `strings` has every '…' and "…" literal by the index of its opening quote.
 */
export function scan(code: string): { masked: string; strings: Map<number, Literal> } {
  const out = code.split("");
  const strings = new Map<number, Literal>();
  const blank = (a: number, b: number) => {
    for (let k = a; k < b; k++) if (out[k] !== "\n") out[k] = " ";
  };
  // One counter per open `${`: braces opened inside it, so its own `}` is found.
  const holes: number[] = [];
  let last = "";
  let i = 0;
  const n = code.length;
  // Template text from `from` up to the closing backtick (returns after it) or a `${` (returns after it).
  const template = (from: number) => {
    let j = from;
    while (j < n && code[j] !== "`" && !(code[j] === "$" && code[j + 1] === "{")) j += code[j] === "\\" ? 2 : 1;
    blank(from, Math.min(j, n));
    if (j >= n) return n;
    if (code[j] === "`") {
      last = "str";
      return j + 1;
    }
    holes.push(0);
    last = "{";
    return j + 2;
  };
  while (i < n) {
    const c = code[i]!;
    const d = code[i + 1];
    if (c === "/" && d === "/") {
      const e = code.indexOf("\n", i);
      blank(i, e < 0 ? n : e);
      i = e < 0 ? n : e;
    } else if (c === "/" && d === "*") {
      const e = code.indexOf("*/", i + 2);
      blank(i, e < 0 ? n : e + 2);
      i = e < 0 ? n : e + 2;
    } else if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < n && code[j] !== c && code[j] !== "\n") j += code[j] === "\\" ? 2 : 1;
      const end = Math.min(j + 1, n);
      strings.set(i, { start: i, end, value: code.slice(i + 1, Math.min(j, n)) });
      blank(i + 1, Math.min(j, n));
      last = "str";
      i = end;
    } else if (c === "`") {
      i = template(i + 1);
    } else if (c === "}" && holes.length && holes[holes.length - 1] === 0) {
      holes.pop();
      i = template(i + 1);
    } else if (c === "/" && (last === "" || BEFORE_REGEX.has(last) || (!WORD.test(last[0]!) && !")]}".includes(last) && last !== "str" && last !== "re"))) {
      let j = i + 1;
      let inClass = false;
      while (j < n && code[j] !== "\n") {
        if (code[j] === "\\") j++;
        else if (code[j] === "[") inClass = true;
        else if (code[j] === "]") inClass = false;
        else if (code[j] === "/" && !inClass) break;
        j++;
      }
      blank(i + 1, Math.min(j, n));
      j++;
      while (j < n && WORD.test(code[j]!)) j++;
      last = "re";
      i = j;
    } else if (/\s/.test(c)) {
      i++;
    } else if (WORD.test(c)) {
      let j = i + 1;
      while (j < n && WORD.test(code[j]!)) j++;
      last = code.slice(i, j);
      i = j;
    } else {
      if (holes.length && c === "{") holes[holes.length - 1]!++;
      else if (holes.length && c === "}") holes[holes.length - 1]!--;
      last = c;
      i++;
    }
  }
  return { masked: out.join(""), strings };
}

/** A module specifier in the code: the string literal it's written in, and whether it's a require(). */
export type Spec = Literal & { require: boolean };

/**
 * Every real import and require in `code`: `from "x"`, `import "x"`, `import("x")`, `require("x")`. Text in strings,
 * comments and regexes is skipped, and so are calls with anything but a plain string (`import(name)`).
 */
export function specifiers(code: string): Spec[] {
  const { masked, strings } = scan(code);
  const out: Spec[] = [];
  const at = (quote: number, call: boolean, require: boolean) => {
    const lit = strings.get(quote);
    if (!lit) return;
    if (call && !/^\s*[),]/.test(masked.slice(lit.end, lit.end + 40))) return;
    out.push({ ...lit, require });
  };
  for (const m of masked.matchAll(/(?<![.\w$])(?:from\s*|import\s*(\(\s*)?)(["'])/g)) at(m.index + m[0].length - 1, Boolean(m[1]), false);
  for (const m of masked.matchAll(/(?<![.\w$])require\s*\(\s*(["'])/g)) at(m.index + m[0].length - 1, true, true);
  return out.sort((a, b) => a.start - b.start);
}

const MODULE_SYNTAX = /(^|[\n;{}])\s*(import\s*[\w*{"'(]|export\s)|(?<![.\w$])require\s*\(\s*["']|(?<![.\w$])import\s*\(/;

/** Whether code needs the module loader (it imports, exports or requires something, outside strings and comments). */
export const usesModules = (code: string) => MODULE_SYNTAX.test(scan(code).masked);

export type Loader = {
  /** The file's text, or null when it isn't there. */
  read(path: string): Promise<string | null>;
  /** Makes a URL a module can be imported from (a blob: URL in the page). */
  url(source: string): string;
  /** The nearest package.json's versions. A run's own copy: packages pinned on the fly (see latest) are added to it. */
  deps: Deps;
  /** Modules served from here instead of esm.sh, by exact specifier (`fs`, `node:fs`, …): node's fs (nodefs.ts). */
  builtins?: Record<string, string>;
  /**
   * The version esm.sh serves as latest for a package that isn't in package.json, so the whole run loads that one
   * version. Each one goes into `unpinned` (with "" when esm.sh didn't say), for node to say which version it got.
   */
  latest?: (name: string) => Promise<string | null>;
  unpinned?: Map<string, string>;
  /**
   * Where a bare import from the file at `from` goes, the lockfile's way (toolchain/pins.ts): an esm.sh URL at the
   * exact version Node would find there, or a file on disk for a workspace package. null: the package.json/latest way.
   */
  bare?: (spec: string, from: string) => Promise<string | { local: string } | null>;
  /** Turns TypeScript into JavaScript (types stripped), for .ts/.mts/.cts/.tsx files. */
  transform?: (code: string, path: string) => Promise<string>;
};

/** Files whose types are stripped before they run, like Node 22.18+ does. */
export const TS_FILE = /\.(m|c)?tsx?$/;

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
  if (loader.transform && TS_FILE.test(path)) code = await loader.transform(code, path);
  code = withMeta(code, path);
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
  // A package with no version in package.json gets one now (esm.sh's latest), so every import of it agrees.
  const pin = async (spec: string) => {
    if (!loader.latest || loader.builtins?.[spec] || /^(https?:|data:|blob:|node:|\.{0,2}\/)/.test(spec) || spec === "." || spec === "..") return;
    const [name] = splitBare(spec);
    if (BUILTINS.has(spec) || name in loader.deps) return;
    const v = await loader.latest(name);
    loader.deps[name] = v ?? "";
    (loader.unpinned ??= new Map()).set(name, v ?? "");
  };
  const remote = (spec: string) => loader.builtins?.[spec] ?? remoteUrl(spec, loader.deps);
  const where = async (spec: string) => {
    if (loader.bare && !loader.builtins?.[spec] && !/^(https?:|data:|blob:|node:|\.{0,2}\/)/.test(spec) && spec !== "." && spec !== ".." && !BUILTINS.has(spec)) {
      const r = await loader.bare(spec, path);
      if (typeof r === "string") return r;
      if (r) return resolveLocal(r.local);
    }
    await pin(spec);
    return remote(spec) ?? (await resolveLocal(spec));
  };

  // Resolve first (async), then rewrite each specifier's string, last first so the earlier offsets hold.
  const specs = specifiers(code);
  const urls: string[] = [];
  for (const s of specs) {
    const url = await where(s.value);
    urls.push(url);
    if (s.require) required.set(s.value, url);
  }
  let body = code;
  for (let k = specs.length - 1; k >= 0; k--) {
    const s = specs[k]!;
    if (s.require) continue; // require("x") stays; the shim below answers it
    body = body.slice(0, s.start) + JSON.stringify(urls[k]) + body.slice(s.end);
  }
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

/** import.meta.url, .filename and .dirname as the file's real path (the module itself runs from a blob: URL). */
export function withMeta(code: string, path: string): string {
  if (!code.includes("import.meta")) return code;
  const { masked } = scan(code);
  const values: Record<string, string> = { url: "file://" + encodeURI(path), filename: path, dirname: dirOf(path) };
  let out = "";
  let last = 0;
  for (const m of masked.matchAll(/(?<![.\w$])import\s*\.\s*meta\s*\.\s*(url|filename|dirname)\b/g)) {
    out += code.slice(last, m.index) + JSON.stringify(values[m[1]!]);
    last = m.index + m[0].length;
  }
  return out + code.slice(last);
}

/** The code that sets up Node's globals (process, Buffer) before the program runs, for code that uses them. */
export function globalsFor(code: string, argv: string[], cwd = "/"): string {
  const out: string[] = [];
  if (/\bprocess\b/.test(code))
    out.push(
      `const { default: p } = await import("${ESM}/node/process.mjs");`,
      `self.process = p; p.argv = ${JSON.stringify(["node", ...argv])}; p.env = {}; p.cwd = () => ${JSON.stringify(cwd)}; for (const [k, v] of [["version", "v22.18.0"], ["versions", { ...p.versions, node: "22.18.0" }]]) Object.defineProperty(p, k, { value: v, writable: true, configurable: true }); p.exit = (c = 0) => { throw Object.assign(new Error("process.exit(" + c + ")"), { exitCode: c, isExit: true }); };`,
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

/** Asks esm.sh which version of `name` it serves for `range` (latest when empty). Throws when esm.sh can't be reached. */
export async function servedVersion(doFetch: typeof fetch, name: string, range = ""): Promise<{ status: number; version: string | null }> {
  const res = await doFetch(`${ESM}/${name}${range ? "@" + range : ""}`);
  return { status: res.status, version: res.ok ? pickedVersion(await res.text()) : null };
}

/** The version esm.sh picked, from the comment on the first line of its answer (`/* esm.sh - lodash@4.18.1 *\/`). */
export function pickedVersion(body: string): string | null {
  const m = /esm\.sh - ((?:@[^/\s]+\/)?[^@\s]+)@([^\s*/]+)/.exec(body.slice(0, 300));
  return m ? m[2]! : null;
}
