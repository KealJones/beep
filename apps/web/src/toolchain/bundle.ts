/**
 * One module from a file and everything local it imports, for node to run: esbuild-wasm bundles the shell's files
 * (types stripped, circular imports fine), while packages stay outside as esm.sh URLs at the lockfile's version and
 * Node's built-ins point at the shims. import.meta.url/filename/dirname keep each file's own path.
 */

import { BUILTINS, ESM, remoteUrl, withMeta, type Deps } from "../esm.ts";
import { dirOf, join } from "./pins.ts";

export type EsbuildApi = {
  build(o: Record<string, unknown>): Promise<{ outputFiles?: { path: string; text: string; contents: Uint8Array }[]; errors: unknown[]; warnings: { text: string }[]; metafile?: { inputs: Record<string, unknown> } }>;
  transform(code: string, o: Record<string, unknown>): Promise<{ code: string }>;
};

export interface BundleIo {
  read(p: string): Promise<string | null>;
  /** Where a bare import from `from` goes: an esm.sh URL, a file on disk (workspace), or null (unknown). */
  bare?(spec: string, from: string): Promise<string | { local: string } | null>;
  /** Modules answered by the run itself (node:fs, node:test, crypto, …), by exact specifier. */
  builtins: Record<string, string>;
  /** The nearest package.json's ranges, for packages the lockfile doesn't have. */
  deps: Deps;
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
        if (io.builtins[spec]) return { path: io.builtins[spec], external: true };
        const bare = spec.replace(/^node:/, "");
        if (spec.startsWith("node:") || BUILTINS.has(bare)) return { path: io.builtins[bare] ?? io.builtins[`node:${bare}`] ?? `${ESM}/node/${bare}.mjs`, external: true };
        if (/^(\.{1,2}(\/|$)|\/)/.test(spec)) {
          const p = await findLocal(join(dirOf(a.importer), spec));
          if (!p) return { errors: [{ text: `Cannot find module '${spec}' imported from ${a.importer}` }] };
          return { path: p, namespace: "shell" };
        }
        const r = io.bare ? await io.bare(spec, a.importer) : null;
        if (typeof r === "string") return { path: r, external: true };
        if (r) {
          const p = await findLocal(r.local);
          if (!p) return { errors: [{ text: `Cannot find module '${spec}' (workspace file ${r.local})` }] };
          return { path: p, namespace: "shell" };
        }
        return { path: remoteUrl(spec, io.deps)!, external: true };
      });
      b.onLoad({ filter: /.*/, namespace: "shell" }, async (a: { path: string }) => {
        const t = await readCached(a.path);
        if (t === null) return { errors: [{ text: `Cannot read ${a.path}` }] };
        const ext = extOf(a.path);
        const loader = LOADERS[ext] ?? "js";
        const contents = loader === "json" || loader === "text" || loader === "empty" ? t : withMeta(t.replace(/^#!.*/, ""), a.path);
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
