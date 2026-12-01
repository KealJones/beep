/**
 * What node's Worker loads for the toolchain (built by Vite as its own worker module): node_modules from the CDN and
 * tsc's system. The page passes its URL (liburl.ts) in the run's setup code; importing it sets globalThis.__beep_lib
 * (a side effect, so the build keeps it: a worker entry's exports are dropped).
 */
import { browserIo, CdnFs } from "./cdnfs.ts";
import { runTsc, toolFs } from "./tsc.ts";

/**
 * Before tsc runs (it reads files one at a time, synchronously): fetch side by side what the last run in this project
 * read, so a second run waits on one round of parallel requests (mostly the browser's HTTP cache: the URLs are
 * versioned and immutable). A first run fetches each file when tsc asks for it, so only what it reads is loaded.
 */
async function warm(cdn: CdnFs, last: string[] = []) {
  await cdn.prefetch(last);
}

const lib = { browserIo, CdnFs, runTsc, toolFs, warm };
export type WorkerLib = typeof lib;
Object.defineProperty(globalThis, "__beep_lib", { value: lib, configurable: true, writable: true, enumerable: false });
