/**
 * What node's Worker loads for the toolchain (built by Vite as its own worker module): node_modules from the CDN and
 * tsc's system. The page passes its URL (liburl.ts) in the run's setup code; importing it sets globalThis.__beep_lib
 * (a side effect, so the build keeps it: a worker entry's exports are dropped).
 */
import { browserIo, CdnFs } from "./cdnfs.ts";
import { runTsc, toolFs } from "./tsc.ts";
import { runEsbuild } from "./gofs.ts";
import { exportsTarget } from "./resolve.ts";
import { candidates, dirOf, join, splitName } from "./pins.ts";

/**
 * Before tsc runs (it reads files one at a time, synchronously): fetch side by side what the last run in this project
 * read, so a second run waits on one round of parallel requests (mostly the browser's HTTP cache: the URLs are
 * versioned and immutable). A first run fetches each file when tsc asks for it, so only what it reads is loaded.
 */
async function warm(cdn: CdnFs, last: string[] = []) {
  await cdn.prefetch(last);
}

/** Text from chunks of bytes or strings, handed on a whole line at a time (process.stdout.write prints lines). */
function lineWriter(emit: (s: string) => void) {
  const dec = new TextDecoder();
  let buf = "";
  return {
    write(b: Uint8Array | string) {
      buf += typeof b === "string" ? b : dec.decode(b, { stream: true });
      const i = buf.lastIndexOf("\n");
      if (i >= 0) {
        emit(buf.slice(0, i + 1));
        buf = buf.slice(i + 1);
      }
    },
    end() {
      if (buf) emit(buf);
      buf = "";
    },
  };
}

type StatFs = { statSync(p: string, o?: { throwIfNoEntry?: boolean }): { isFile(): boolean; isDirectory(): boolean } | undefined; readFileSync(p: string, enc: string): string | Uint8Array };

/**
 * require.resolve as Node does it, over node's sync fs (the shell's files, node_modules from the CDN): files with
 * .js/.json/.node, folders by package.json main or index, packages up the node_modules folders by exports (require
 * conditions) or main. Throws MODULE_NOT_FOUND like Node when nothing's there.
 */
function resolveSync(spec: string, from: string, fs: StatFs, builtin: (s: string) => boolean): string {
  if (builtin(spec)) return spec;
  const st = (p: string) => {
    try {
      return fs.statSync(p, { throwIfNoEntry: false }) ?? null;
    } catch {
      return null;
    }
  };
  const isFile = (p: string) => Boolean(st(p)?.isFile());
  const json = (p: string) => {
    try {
      return JSON.parse(String(fs.readFileSync(p, "utf8"))) as Record<string, unknown>;
    } catch {
      return null;
    }
  };
  const asFile = (p: string) => [p, `${p}.js`, `${p}.json`, `${p}.node`].find(isFile) ?? null;
  const asDir = (p: string): string | null => {
    const main = st(p)?.isDirectory() ? json(`${p}/package.json`)?.main : undefined;
    if (typeof main === "string") {
      const m = join(p, main);
      const hit = asFile(m) ?? [`${m}/index.js`, `${m}/index.json`].find(isFile);
      if (hit) return hit;
    }
    return [`${p}/index.js`, `${p}/index.json`, `${p}/index.node`].find(isFile) ?? null;
  };
  const base = from.startsWith("file://") ? decodeURIComponent(new URL(from).pathname) : from;
  const dir = base.endsWith("/") ? base.slice(0, -1) || "/" : dirOf(base);
  let hit: string | null = null;
  if (/^(\.{1,2}(\/|$)|\/)/.test(spec)) {
    const p = join(dir, spec);
    hit = asFile(p) ?? asDir(p);
  } else {
    const [name, sub] = splitName(spec);
    for (const pkgDir of candidates(dir, name)) {
      if (!st(pkgDir)?.isDirectory()) continue;
      const pkg = json(`${pkgDir}/package.json`);
      const t = exportsTarget(pkg?.exports as never, sub ? `./${sub}` : ".", ["node", "require", "default"]);
      if (t !== undefined) {
        hit = t === null ? null : join(pkgDir, t);
        break;
      }
      hit = sub ? (asFile(join(pkgDir, sub)) ?? asDir(join(pkgDir, sub))) : asDir(pkgDir);
      break;
    }
  }
  if (!hit) throw Object.assign(new Error(`Cannot find module '${spec}'\nRequire stack:\n- ${base}`), { code: "MODULE_NOT_FOUND" });
  return hit;
}

const lib = { browserIo, CdnFs, lineWriter, resolveSync, runEsbuild, runTsc, toolFs, warm };
export type WorkerLib = typeof lib;
Object.defineProperty(globalThis, "__beep_lib", { value: lib, configurable: true, writable: true, enumerable: false });
