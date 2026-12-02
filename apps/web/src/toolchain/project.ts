/**
 * The page's side of the toolchain: which project a command runs in, its pinned packages (pins.ts), where a bare
 * import goes, and esbuild-wasm for stripping types. Nothing here downloads a package: versions come from the
 * lockfile, files and modules from the CDN when something uses them.
 */

import { exportsTarget } from "./resolve.ts";
import { dirOf, esmUrl, findPkg, findRoot, JSDELIVR, join, layoutFromLock, layoutFromPins, pinsFile, splitName, withPins, type Layout } from "./pins.ts";

export interface ReadFs {
  readFile(p: string): Promise<string>;
  exists(p: string): Promise<boolean>;
}

export type Project = { root: string; lock: string | null; layout: Layout; pkg: Record<string, unknown> };

const readJson = async (fs: ReadFs, p: string): Promise<Record<string, unknown> | null> => {
  try {
    return JSON.parse(await fs.readFile(p)) as Record<string, unknown>;
  } catch {
    return null;
  }
};

/** The project `cwd` is in, with its layout: the lockfile's tree, plus anything npm install pinned with no lockfile. */
export async function loadProject(fs: ReadFs, cwd: string): Promise<Project | null> {
  const found = await findRoot(cwd, (p) => fs.exists(p));
  if (!found) return null;
  const pkg = (await readJson(fs, join(found.root, "package.json"))) ?? {};
  let layout: Layout;
  if (found.lock) {
    try {
      layout = layoutFromLock(found.root, await fs.readFile(found.lock));
    } catch {
      layout = layoutFromPins(found.root, {}, "none");
    }
  } else layout = layoutFromPins(found.root, {}, "none");
  const pins = ((await readJson(fs, pinsFile(found.root))) ?? {}) as Record<string, string>;
  if (Object.keys(pins).length) layout = withPins(layout, pins);
  if (!found.lock && Object.keys(pins).length) layout.source = "package.json";
  return { root: found.root, lock: found.lock, layout, pkg };
}

/** The file a workspace package's entry (or `sub`) is, from its package.json (exports, module, main). */
export async function workspaceEntry(fs: ReadFs, dir: string, sub: string, conditions = ["import", "node", "default"]): Promise<string> {
  const pkg = (await readJson(fs, `${dir}/package.json`)) ?? {};
  const t = exportsTarget(pkg.exports as never, sub ? `./${sub}` : ".", conditions);
  if (t) return join(dir, t);
  if (sub) return join(dir, sub);
  return join(dir, String(pkg.module ?? pkg.main ?? "index.js"));
}

/**
 * Where a bare import in the file at `from` goes: the lockfile's version of the package Node would find from there
 * (esm.sh), or the workspace's own file for a linked package. null when the layout doesn't have it.
 */
export async function bareImport(fs: ReadFs, layout: Layout, spec: string, from: string): Promise<string | { local: string } | null> {
  const [name, sub] = splitName(spec);
  const found = findPkg(layout, dirOf(from), name);
  if (!found) return null;
  if (found.pkg.link) return { local: await workspaceEntry(fs, found.pkg.link, sub) };
  return esmUrl(name, found.pkg.version, sub ? `/${sub}` : "");
}

// ── esbuild-wasm in the page (type stripping) ──

export const ESBUILD_VERSION = "0.28.2";
export const esbuildUrls = (v = ESBUILD_VERSION) => ({ module: `${JSDELIVR}/esbuild-wasm@${v}/esm/browser.min.js`, wasm: `${JSDELIVR}/esbuild-wasm@${v}/esbuild.wasm` });

import type { EsbuildApi } from "./bundle.ts";

type Esbuild = EsbuildApi & { initialize(o: { wasmURL: string; worker?: boolean }): Promise<void> };
let pageEsbuild: Promise<Esbuild> | null = null;

/** esbuild-wasm, loaded from jsDelivr once per page. */
export function loadEsbuild(): Promise<Esbuild> {
  return (pageEsbuild ??= (async () => {
    const u = esbuildUrls();
    const m = (await import(/* @vite-ignore */ u.module)) as Esbuild;
    await m.initialize({ wasmURL: u.wasm, worker: true });
    return m;
  })().catch((e) => {
    pageEsbuild = null;
    throw e;
  }));
}

/** TypeScript to JavaScript with the types erased and every import kept, like Node's type stripping. */
export async function stripTypes(code: string, path: string): Promise<string> {
  const e = await loadEsbuild();
  const r = await e.transform(code, {
    loader: path.endsWith("x") ? "tsx" : "ts",
    target: "esnext",
    sourcefile: path,
    tsconfigRaw: { compilerOptions: { verbatimModuleSyntax: true } },
  });
  return r.code;
}
