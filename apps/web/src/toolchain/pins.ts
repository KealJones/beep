/**
 * Which exact version of every package a project gets, with no node_modules on disk: the lockfile's tree, as npm ci
 * would lay it out, kept as a map from each package's folder (where node_modules/<name> would be) to its name and
 * version. Files for those folders come from a CDN (cdnfs.ts); code to run comes from esm.sh at the same version.
 * No lockfile: package.json's ranges, resolved to exact versions through jsDelivr and kept in a small cache file.
 */

export type Pkg = {
  name: string;
  version: string;
  /** A workspace package (or file: link): the folder it points to, on the shell's disk. */
  link?: string;
  dev?: boolean;
  optional?: boolean;
  /** The package's bins, when the lockfile lists them. */
  bin?: Record<string, string>;
};

export type Layout = {
  /** The project root: the folder with the lockfile (or package.json). */
  root: string;
  source: "package-lock.json" | "package.json" | "none";
  /** By folder: `/repos/x/node_modules/vite` → vite@8.3.8. */
  packages: Record<string, Pkg>;
  /** Packages left out: native builds for one OS or CPU (they can't run in a browser), and ones not on npm. */
  skipped: { path: string; name: string; why: string }[];
  /** Workspace folders (`packages/core`), absolute. */
  workspaces: string[];
};

export const JSDELIVR = "https://cdn.jsdelivr.net/npm";
export const UNPKG = "https://unpkg.com";
export const ESM_SH = "https://esm.sh";
export const JSDELIVR_DATA = "https://data.jsdelivr.com/v1/packages/npm";

export const rawUrl = (name: string, version: string, file = "", cdn = JSDELIVR) => `${cdn}/${name}@${version}${file ? "/" + file.replace(/^\/+/, "") : ""}`;
export const listUrl = (name: string, version: string) => `${JSDELIVR_DATA}/${name}@${version}?structure=flat`;
export const resolveUrl = (name: string, range: string) => `${JSDELIVR_DATA}/${name}/resolved?specifier=${encodeURIComponent(range || "latest")}`;
export const esmUrl = (name: string, version: string, sub = "") => `${ESM_SH}/${name}@${version}${sub}`;

export function normPath(p: string) {
  const out: string[] = [];
  for (const part of p.split("/")) {
    if (part === "..") out.pop();
    else if (part && part !== ".") out.push(part);
  }
  return "/" + out.join("/");
}
export const join = (dir: string, rel: string) => normPath(rel.startsWith("/") ? rel : `${dir}/${rel}`);
export const dirOf = (p: string) => p.slice(0, p.lastIndexOf("/")) || "/";

/** The package name in a node_modules path's last segment: `a/node_modules/@s/b` → `@s/b`. */
export function nameAt(key: string) {
  const i = key.lastIndexOf("node_modules/");
  return i < 0 ? null : key.slice(i + "node_modules/".length);
}

type LockEntry = {
  name?: string;
  version?: string;
  resolved?: string;
  link?: boolean;
  dev?: boolean;
  optional?: boolean;
  os?: string[];
  cpu?: string[];
  bin?: Record<string, string> | string;
  dependencies?: Record<string, LockEntry | string>;
  requires?: Record<string, string>;
};

/** npm's lockfile (v1, v2 or v3) as the tree npm ci would make under `root`. */
export function layoutFromLock(root: string, lockText: string): Layout {
  const lock = JSON.parse(lockText) as { lockfileVersion?: number; packages?: Record<string, LockEntry>; dependencies?: Record<string, LockEntry> };
  const layout: Layout = { root, source: "package-lock.json", packages: {}, skipped: [], workspaces: [] };
  const add = (key: string, e: LockEntry) => {
    const name = e.name ?? nameAt(key);
    if (!name) return;
    const path = join(root, key);
    if (e.link) {
      const target = join(root, e.resolved ?? "");
      const t = lock.packages?.[e.resolved ?? ""];
      layout.packages[path] = { name, version: t?.version ?? "0.0.0", link: target };
      return;
    }
    if (e.os || e.cpu) {
      layout.skipped.push({ path, name, why: `native build for ${[...(e.os ?? []), ...(e.cpu ?? [])].join("/")}` });
      return;
    }
    const v = e.version ?? "";
    if (!/^\d+\.\d+\.\d+/.test(v)) {
      layout.skipped.push({ path, name, why: `not a registry version (${v || e.resolved || "none"})` });
      return;
    }
    const bin = typeof e.bin === "string" ? { [name.split("/").pop()!]: e.bin } : e.bin;
    layout.packages[path] = { name, version: v, ...(e.dev ? { dev: true } : {}), ...(e.optional ? { optional: true } : {}), ...(bin ? { bin } : {}) };
  };
  if (lock.packages) {
    for (const [key, e] of Object.entries(lock.packages)) {
      if (!key) continue;
      if (!key.includes("node_modules/")) layout.workspaces.push(join(root, key));
      else add(key, e);
    }
  } else if (lock.dependencies) {
    const walk = (deps: Record<string, LockEntry | string>, base: string) => {
      for (const [name, e] of Object.entries(deps)) {
        if (typeof e === "string") continue;
        const key = `${base}node_modules/${name}`;
        add(key, { ...e, name, version: e.version?.startsWith("file:") ? undefined : e.version, ...(e.version?.startsWith("file:") ? { link: true, resolved: e.version.slice(5) } : {}) });
        if (e.dependencies) walk(e.dependencies, `${key}/`);
      }
    };
    walk(lock.dependencies, "");
  }
  return layout;
}

/** A layout with only package.json's own dependencies at the top, each at the exact version `pins` gives. */
export function layoutFromPins(root: string, pins: Record<string, string>, source: Layout["source"] = "package.json"): Layout {
  const layout: Layout = { root, source, packages: {}, skipped: [], workspaces: [] };
  for (const [name, version] of Object.entries(pins)) layout.packages[`${root === "/" ? "" : root}/node_modules/${name}`] = { name, version };
  return layout;
}

/** The folders a lookup of `name` from `from` checks, nearest first (Node's walk up the node_modules folders). */
export function candidates(from: string, name: string): string[] {
  const out: string[] = [];
  for (let d = from; ; d = dirOf(d)) {
    if (!d.endsWith("/node_modules")) out.push(`${d === "/" ? "" : d}/node_modules/${name}`);
    if (d === "/") return out;
  }
}

/** Which copy of `name` code in folder `from` gets, the way Node finds it: the nearest node_modules/<name> in the layout. */
export function findPkg(layout: Layout, from: string, name: string): { dir: string; pkg: Pkg } | null {
  for (const dir of candidates(from, name)) {
    const pkg = layout.packages[dir];
    if (pkg) return { dir, pkg };
  }
  return null;
}

/** The package that owns a path in the tree: the deepest package folder above it, and the path inside it. */
export function ownerOf(layout: Layout, path: string): { dir: string; pkg: Pkg; rel: string } | null {
  let i = path.lastIndexOf("/node_modules/");
  while (i >= 0) {
    const after = path.slice(i + 14).split("/");
    const n = after[0]?.startsWith("@") ? 2 : 1;
    const dir = path.slice(0, i + 14) + after.slice(0, n).join("/");
    const pkg = layout.packages[dir];
    if (pkg) return { dir, pkg, rel: after.slice(n).join("/") };
    // lastIndexOf(…, -1) searches from 0 again: stop after the one at the start.
    i = i > 0 ? path.lastIndexOf("/node_modules/", i - 1) : -1;
  }
  return null;
}

/** The bare package name and the rest: `@a/b/c` → [`@a/b`, `c`]. */
export function splitName(spec: string): [string, string] {
  const parts = spec.split("/");
  const n = spec.startsWith("@") ? 2 : 1;
  return [parts.slice(0, n).join("/"), parts.slice(n).join("/")];
}

/** The project a command in `cwd` belongs to: the nearest folder going up with a lockfile, else with a package.json. */
export async function findRoot(cwd: string, exists: (p: string) => Promise<boolean>): Promise<{ root: string; lock: string | null } | null> {
  let pkgDir: string | null = null;
  for (let d = cwd; ; d = dirOf(d)) {
    const at = (f: string) => (d === "/" ? `/${f}` : `${d}/${f}`);
    if (await exists(at("package-lock.json"))) return { root: d, lock: at("package-lock.json") };
    if (!pkgDir && (await exists(at("package.json")))) pkgDir = d;
    if (d === "/") break;
  }
  return pkgDir ? { root: pkgDir, lock: null } : null;
}

/** The workspace folder that has `cwd` (for npm -w and scripts), or the root. */
export function workspaceOf(layout: Layout, cwd: string) {
  return layout.workspaces.filter((w) => cwd === w || cwd.startsWith(w + "/")).sort((a, b) => b.length - a.length)[0] ?? layout.root;
}

/** Where the cache of versions pinned for a project with no lockfile lives (one small JSON per project). */
export const pinsFile = (root: string) => `/home/.cache/npm-pins/${root.replace(/^\//, "").replace(/\//g, "__") || "root"}.json`;

/** Merges pins (name → exact version) into the top of a layout, without replacing what the lockfile has. */
export function withPins(layout: Layout, pins: Record<string, string>): Layout {
  const packages = { ...layout.packages };
  for (const [name, version] of Object.entries(pins)) {
    const dir = `${layout.root === "/" ? "" : layout.root}/node_modules/${name}`;
    packages[dir] ??= { name, version };
  }
  return { ...layout, packages };
}

/** Every dependency range a package.json asks for (dependencies, devDependencies, optional), for `npm install`. */
export function wanted(pkgJson: Record<string, unknown>): Record<string, string> {
  const pick = (k: string) => (pkgJson[k] && typeof pkgJson[k] === "object" ? (pkgJson[k] as Record<string, string>) : {});
  return { ...pick("optionalDependencies"), ...pick("devDependencies"), ...pick("dependencies") };
}

/** A count and a short list of the top-level packages, for npm ci / npm install to print. */
export function summary(layout: Layout) {
  const all = Object.entries(layout.packages);
  const base = layout.root === "/" ? "" : layout.root;
  const top = all.filter(([dir, p]) => dir === `${base}/node_modules/${p.name}`);
  return {
    count: all.filter(([, p]) => !p.link).length,
    links: all.filter(([, p]) => p.link).length,
    top: top.filter(([, p]) => !p.link).map(([, p]) => `${p.name}@${p.version}`).sort(),
  };
}
