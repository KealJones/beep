/**
 * Node's package resolution, for packages read from the CDN (cdnfs.ts) or a workspace: package.json `exports` and
 * `imports` (conditions, subpath patterns), the `browser` field, then mainFields, extensions and index files.
 * Works over any file system with exists/isDir/readJson, sync or async.
 */

export type Conditions = string[];

type Exports = string | null | Exports[] | { [k: string]: Exports };

/** The target `exports` (or `imports`) gives for `sub` ("." or "./x"), or undefined when it doesn't say, null when it forbids. */
export function exportsTarget(exp: Exports | undefined, sub: string, conditions: Conditions): string | null | undefined {
  if (exp === undefined) return undefined;
  const isMap = exp && typeof exp === "object" && !Array.isArray(exp) && Object.keys(exp).some((k) => k.startsWith(".") || k.startsWith("#"));
  const map: Record<string, Exports> = isMap ? (exp as Record<string, Exports>) : { ".": exp };
  if (sub in map && !sub.includes("*")) return pick(map[sub]!, conditions, "");
  // Subpath patterns: the longest matching key with a *.
  let best: { key: string; star: string } | null = null;
  for (const key of Object.keys(map)) {
    const i = key.indexOf("*");
    if (i < 0) {
      // Old-style folder mapping: "./lib/": "./dist/".
      if (key.endsWith("/") && sub.startsWith(key) && (!best || key.length > best.key.length)) best = { key, star: sub.slice(key.length) };
      continue;
    }
    const pre = key.slice(0, i);
    const post = key.slice(i + 1);
    if (sub.startsWith(pre) && sub.endsWith(post) && sub.length >= key.length - 1 && (!best || pre.length > best.key.indexOf("*")))
      best = { key, star: sub.slice(pre.length, sub.length - post.length) };
  }
  if (!best) return isMap || sub === "." ? (isMap ? undefined : pick(exp!, conditions, "")) : undefined;
  const t = pick(map[best.key]!, conditions, best.star);
  return best.key.endsWith("/") && t ? t + best.star : t;
}

function pick(t: Exports, conditions: Conditions, star: string): string | null | undefined {
  if (t === null) return null;
  if (typeof t === "string") return t.replace(/\*/g, star);
  if (Array.isArray(t)) {
    for (const x of t) {
      const r = pick(x, conditions, star);
      if (r) return r;
    }
    return undefined;
  }
  for (const [k, v] of Object.entries(t)) {
    if (k === "default" || conditions.includes(k)) {
      const r = pick(v, conditions, star);
      if (r !== undefined) return r;
    }
  }
  return undefined;
}

export interface ResolveFs {
  isFile(p: string): boolean | Promise<boolean>;
  isDir(p: string): boolean | Promise<boolean>;
  readJson(p: string): Record<string, unknown> | null | Promise<Record<string, unknown> | null>;
}

export type ResolveOpts = {
  conditions: Conditions;
  mainFields: string[];
  extensions: string[];
  /** Use package.json's browser field (esbuild's platform browser). */
  browser: boolean;
};

export const BROWSER: ResolveOpts = { conditions: ["browser", "import", "module", "default"], mainFields: ["browser", "module", "main"], extensions: [".tsx", ".ts", ".jsx", ".js", ".mjs", ".cjs", ".css", ".json"], browser: true };
export const NODE: ResolveOpts = { conditions: ["node", "import", "module", "default"], mainFields: ["module", "main"], extensions: [".tsx", ".ts", ".jsx", ".js", ".mjs", ".cjs", ".json"], browser: false };

const clean = (p: string) => {
  const out: string[] = [];
  for (const part of p.split("/")) {
    if (part === "..") out.pop();
    else if (part && part !== ".") out.push(part);
  }
  return "/" + out.join("/");
};

/** A file at `p`, trying the extensions and index files the way bundlers do. */
export async function asFile(fs: ResolveFs, p: string, o: ResolveOpts): Promise<string | null> {
  if (await fs.isFile(p)) return p;
  for (const e of o.extensions) if (await fs.isFile(p + e)) return p + e;
  // TypeScript's habit: ./x.js written for ./x.ts.
  const m = /\.(m|c)?js$/.exec(p);
  if (m) for (const e of [`.${m[1] ?? ""}ts`, `.${m[1] ?? ""}tsx`]) if (await fs.isFile(p.slice(0, -m[0].length) + e)) return p.slice(0, -m[0].length) + e;
  if (await fs.isDir(p)) {
    for (const e of o.extensions) if (await fs.isFile(`${p}/index${e}`)) return `${p}/index${e}`;
  }
  return null;
}

/**
 * The file `sub` ("" for the package itself) means inside the package at `dir`, or null when it isn't there, or
 * false when the browser field maps it away (an empty module).
 */
export async function inPackage(fs: ResolveFs, dir: string, sub: string, o: ResolveOpts): Promise<string | null | false> {
  const pkg = (await fs.readJson(`${dir}/package.json`)) ?? {};
  const t = exportsTarget(pkg.exports as Exports | undefined, sub ? `./${sub}` : ".", o.conditions);
  if (t === null) return null;
  if (t !== undefined) {
    const p = clean(`${dir}/${t}`);
    return (await fs.isFile(p)) ? browserMap(fs, pkg, dir, p, o) : null;
  }
  if (sub) {
    const p = await asFile(fs, clean(`${dir}/${sub}`), o);
    return p ? browserMap(fs, pkg, dir, p, o) : null;
  }
  for (const f of o.mainFields) {
    const v = pkg[f];
    if (typeof v !== "string") continue;
    const p = await asFile(fs, clean(`${dir}/${v}`), o);
    if (p) return browserMap(fs, pkg, dir, p, o);
  }
  const p = await asFile(fs, `${dir}/index`, o);
  return p ? browserMap(fs, pkg, dir, p, o) : null;
}

/** package.json's browser map applied to a file in the package (`"./lib/node.js": "./lib/browser.js"` or false). */
async function browserMap(fs: ResolveFs, pkg: Record<string, unknown>, dir: string, file: string, o: ResolveOpts): Promise<string | false> {
  const b = pkg.browser;
  if (!o.browser || !b || typeof b !== "object") return file;
  for (const [k, v] of Object.entries(b as Record<string, string | false>)) {
    if (!k.startsWith(".")) continue;
    const from = clean(`${dir}/${k}`);
    if (from === file || (await asFile(fs, from, o)) === file) {
      if (v === false) return false;
      return (await asFile(fs, clean(`${dir}/${v}`), o)) ?? file;
    }
  }
  return file;
}

/** A bare module the browser field of the importing package maps away (false) or to another module. */
export function browserAlias(pkg: Record<string, unknown> | null, spec: string, o: ResolveOpts): string | false | undefined {
  const b = pkg?.browser;
  if (!o.browser || !b || typeof b !== "object") return undefined;
  const v = (b as Record<string, string | false>)[spec];
  return v === undefined ? undefined : v;
}
