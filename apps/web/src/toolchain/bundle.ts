/**
 * One module from a file and everything local it imports, for node to run: esbuild-wasm bundles the shell's files
 * (types stripped, circular imports fine), while packages stay outside as esm.sh URLs at the lockfile's version and
 * Node's built-ins point at the shims. import.meta.url/filename/dirname keep each file's own path.
 */

import { BUILTINS, ESM, remoteUrl, scan, withMeta, type Deps } from "../esm.ts";
import { dirOf, join } from "./pins.ts";

export type EsbuildApi = {
  build(o: Record<string, unknown>): Promise<{ outputFiles?: { path: string; text: string; contents: Uint8Array }[]; errors: unknown[]; warnings: { text: string }[]; metafile?: { inputs: Record<string, unknown> } }>;
  transform(code: string, o: Record<string, unknown>): Promise<{ code: string }>;
};

export interface BundleIo {
  read(p: string): Promise<string | null>;
  /** Where a bare import from `from` goes: an esm.sh URL, a file on disk (workspace), or null (unknown). */
  bare?(spec: string, from: string, kind?: string): Promise<string | { local: string } | false | null>;
  /** Modules answered by the run itself (node:fs, node:test, crypto, …), by exact specifier. */
  builtins: Record<string, string>;
  /** The nearest package.json's ranges, for packages the lockfile doesn't have. */
  deps: Deps;
  /** import(x) with a computed x goes to globalThis.__beep_import at run time (npx: config files, plugins). */
  runtimeImports?: boolean;
}

/**
 * import() and require() with a computed argument, which esbuild would try to expand from a folder listing it can't
 * make here: import(x) in the file at `path` becomes __beep_import(path)(x) (the run loads that module then, see
 * commands.ts), and so does the `new Function("m", "return import(m)")` trick; require(`…${x}`) stays a run-time
 * require.
 */
export function runtimeImports(code: string, path: string): string {
  if (!/\b(import|require)\s*\(/.test(code)) return code;
  const { masked, strings } = scan(code);
  const hook = `__beep_import(${JSON.stringify(path)})`;
  const edits: [number, number, string][] = [];
  // A method named import (`import(x) { … }`) is a definition, not a call: its ) is followed by {.
  const isMethod = (open: number) => {
    let depth = 0;
    for (let i = open; i < masked.length; i++) {
      const ch = masked[i];
      if (ch === "(") depth++;
      else if (ch === ")" && --depth === 0) return /^\s*\{/.test(masked.slice(i + 1, i + 40));
    }
    return false;
  };
  for (const m of masked.matchAll(/(?<![.\w$])(import|require)\s*\(\s*(.)/g)) {
    const q = m[2];
    if (q === '"' || q === "'" || (m[1] === "require" && q !== "`")) continue;
    // A template with nothing substituted is a plain string to esbuild.
    if (q === "`") {
      const open = m.index! + m[0].length - 1;
      const close = masked.indexOf("`", open + 1);
      if (close > 0 && !masked.slice(open, close).includes("${")) continue;
    }
    if (isMethod(masked.indexOf("(", m.index!))) continue;
    edits.push([m.index!, m.index! + m[1]!.length, m[1] === "import" ? hook : "(0, require)"]);
  }
  for (const lit of strings.values()) {
    const f = /^return import\((\w+)\)$/.exec(lit.value);
    if (f) edits.push([lit.start, lit.end, JSON.stringify(`return globalThis.${hook}(${f[1]})`)]);
  }
  edits.sort((x, y) => x[0] - y[0]);
  let out = "";
  let last = 0;
  for (const [from, to, text] of edits) {
    out += code.slice(last, from) + text;
    last = to;
  }
  return out + code.slice(last);
}

const LOADERS: Record<string, string> = { ".ts": "ts", ".mts": "ts", ".cts": "ts", ".tsx": "tsx", ".jsx": "jsx", ".js": "js", ".mjs": "js", ".cjs": "js", ".json": "json", ".txt": "text", ".css": "empty" };
const extOf = (p: string) => /\.[^./]+$/.exec(p)?.[0] ?? "";
const TRY = ["", ".ts", ".tsx", ".js", ".mjs", ".cjs", ".json", "/index.ts", "/index.js", "/index.mjs"];

/** Bundles `entry` (a file on the shell's disk, or `code` standing in for it) into one ESM module's text. */
export async function bundleForRun(esbuild: EsbuildApi, entry: string, io: BundleIo, code?: string): Promise<{ text: string; inputs: Record<string, string> }> {
  const inputs: Record<string, string> = {};
  const readCached = async (p: string) => {
    if (p in inputs) return inputs[p]!;
    const t = p === entry && code !== undefined ? code : await io.read(p);
    if (t !== null) inputs[p] = t;
    return t;
  };
  const findLocal = async (p: string) => {
    for (const s of TRY) if ((await readCached(p + s)) !== null) return p + s;
    const m = /\.(m|c)?js$/.exec(p);
    if (m) for (const e of [`.${m[1] ?? ""}ts`, ".tsx"]) if ((await readCached(p.slice(0, -m[0].length) + e)) !== null) return p.slice(0, -m[0].length) + e;
    return null;
  };
  const plugin = {
    name: "beep-shell",
    setup(b: { onResolve: Function; onLoad: Function }) {
      b.onResolve({ filter: /.*/ }, async (a: { path: string; importer: string; kind: string }) => {
        const spec = a.path;
        if (a.kind === "entry-point") return { path: spec, namespace: "shell" };
        if (/^(https?:|data:|blob:)/.test(spec)) return { path: spec, external: true };
        const bare = spec.replace(/^node:/, "");
        if (io.builtins[spec]) return { path: io.builtins[spec], external: true };
        if (spec.startsWith("node:") || BUILTINS.has(bare)) return { path: io.builtins[bare] ?? io.builtins[`node:${bare}`] ?? `${ESM}/node/${bare}.mjs`, external: true };
        if (/^(\.{1,2}(\/|$)|\/)/.test(spec)) {
          const p = await findLocal(join(dirOf(a.importer), spec));
          if (!p) return { errors: [{ text: `Cannot find module '${spec}' imported from ${a.importer}` }] };
          // A native addon can't load here: like one built for another platform.
          if (p.endsWith(".node")) return { path: p, namespace: "missing" };
          return { path: p, namespace: "shell" };
        }
        const r = io.bare ? await io.bare(spec, a.importer, a.kind) : null;
        // Not installed (a native package for another OS): Node's MODULE_NOT_FOUND when it's loaded, which code catches.
        if (r === false) return { path: spec, namespace: "missing" };
        if (typeof r === "string") return { path: r, external: true };
        if (r) {
          const p = await findLocal(r.local);
          if (!p) return { errors: [{ text: `Cannot find module '${spec}' (workspace file ${r.local})` }] };
          return { path: p, namespace: "shell" };
        }
        return { path: remoteUrl(spec, io.deps)!, external: true };
      });
      b.onLoad({ filter: /.*/, namespace: "missing" }, (a: { path: string }) => ({
        contents: `throw Object.assign(new Error(${JSON.stringify(`Cannot find module '${a.path}'`)}), { code: "MODULE_NOT_FOUND" });`,
        loader: "js",
      }));
      b.onLoad({ filter: /.*/, namespace: "shell" }, async (a: { path: string }) => {
        const t = await readCached(a.path);
        if (t === null) return { errors: [{ text: `Cannot read ${a.path}` }] };
        const ext = extOf(a.path);
        const loader = LOADERS[ext] ?? "js";
        let contents = loader === "json" || loader === "text" || loader === "empty" ? t : withMeta(t.replace(/^#!.*/, ""), a.path);
        // CommonJS's own __dirname and __filename, unless the file makes its own (ESM's fileURLToPath(import.meta.url) habit).
        if (io.runtimeImports && loader !== "json" && loader !== "text" && loader !== "empty") contents = runtimeImports(contents, a.path);
        if (loader === "js" && /\b__(dirname|filename)\b/.test(contents) && !/\b(?:const|let|var|function)\s+__(?:dirname|filename)\b/.test(contents))
          contents = `var __filename = ${JSON.stringify(a.path)}, __dirname = ${JSON.stringify(dirOf(a.path))};${contents}`;
        return { contents, loader, resolveDir: dirOf(a.path) };
      });
    },
  };
  const r = await esbuild.build({
    entryPoints: [entry],
    bundle: true,
    write: false,
    format: "esm",
    platform: "neutral",
    target: "esnext",
    keepNames: true,
    charset: "utf8",
    logLevel: "silent",
    mainFields: ["module", "main"],
    tsconfigRaw: { compilerOptions: { verbatimModuleSyntax: true } },
    plugins: [plugin],
  });
  return { text: r.outputFiles![0]!.text, inputs };
}

/** esbuild's errors as Node-ish text. */
export function buildErrors(e: unknown): string {
  const errs = (e as { errors?: { text: string; location?: { file: string; line: number; column: number } }[] }).errors;
  if (!errs?.length) return String((e as Error)?.message ?? e);
  return errs.map((x) => (x.location ? `${x.location.file}:${x.location.line}:${x.location.column}: ${x.text}` : x.text)).join("\n");
}
