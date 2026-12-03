// The reader's tools: the web chat's definitions (core's toolDefs), run by the web chat's own code (apps/web tools.ts)
// where it can be. The shell gets an empty in-memory disk and no network. Web search and fetch are Anthropic's server
// tools, which the API runs itself, so the harness can't answer them: they're stand-ins with the same names.

import type Anthropic from "@anthropic-ai/sdk";
import { runLookup, toolDefs, type Profile, type TurnLookups } from "@beep/core";
import type { Disk } from "@beep/web/workspace";
import * as git from "isomorphic-git";
import { InMemoryFs } from "just-bash/browser";

export const NO_NETWORK = "The network isn't available in this eval.";
export const notInEval = (name: string) => `${name} isn't available in this eval.`;

const stub = (name: string, description: string, field: string): Anthropic.Tool => ({
  name,
  description,
  input_schema: { type: "object", properties: { [field]: { type: "string" } }, required: [field] },
});
const STUBS: Record<string, Anthropic.Tool> = {
  web_search: stub("web_search", "Search the web.", "query"),
  web_fetch: stub("web_fetch", "Read a web page.", "url"),
};

/** What the reader is offered, in the web chat's order: its bash, lookups and search_files as they are, web search and fetch as stand-ins. */
export const READER_TOOLS: Anthropic.Tool[] = toolDefs("").map((t) => STUBS[t.name] ?? (t as Anthropic.Tool));

/**
 * An empty disk for the shell: just-bash's InMemoryFs with the fs.promises shape the web chat's shell and isomorphic-git
 * expect, and an http that refuses (so git clone and push can't reach GitHub).
 */
export function emptyDisk(): Disk {
  const mem = new InMemoryFs();
  // InMemoryFs puts the code in the message ("ENOENT: …"); git and the shell look for err.code.
  const coded = async <T>(run: () => Promise<T>): Promise<T> => {
    try {
      return await run();
    } catch (e) {
      throw Object.assign(e as Error, { code: /^(E[A-Z]+)/.exec((e as Error).message)?.[1] });
    }
  };
  const stat = (s: Awaited<ReturnType<InMemoryFs["stat"]>>) => ({
    isFile: () => s.isFile,
    isDirectory: () => s.isDirectory,
    isSymbolicLink: () => s.isSymbolicLink,
    size: s.size,
    mode: s.mode,
    mtimeMs: s.mtime.getTime(),
    ctimeMs: s.mtime.getTime(),
  });
  const utf8 = (opts: unknown) => opts === "utf8" || (opts as { encoding?: string } | undefined)?.encoding === "utf8";
  const promises = {
    readFile: (p: string, opts?: unknown) => coded<string | Uint8Array>(() => (utf8(opts) ? mem.readFile(p) : mem.readFileBuffer(p))),
    writeFile: (p: string, data: string | Uint8Array) => coded(() => mem.writeFile(p, data)),
    unlink: (p: string) => coded(() => mem.rm(p)),
    readdir: (p: string) => coded(() => mem.readdir(p)),
    mkdir: (p: string) => coded(() => mem.mkdir(p)),
    rmdir: (p: string) => coded(() => mem.rm(p)),
    stat: (p: string) => coded(async () => stat(await mem.stat(p))),
    lstat: (p: string) => coded(async () => stat(await mem.lstat(p))),
    readlink: (p: string) => coded(() => mem.readlink(p)),
    symlink: (target: string, p: string) => coded(() => mem.symlink(target, p)),
  };
  return { fs: { promises }, git, http: { request: async () => { throw new Error(NO_NETWORK); } } };
}

/** Signed out of GitHub, with nothing saved. */
const EMPTY_STORE = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
const offline = (async () => {
  throw new Error(NO_NETWORK);
}) as unknown as typeof fetch;

/**
 * Runs one reader tool call. search_history, read_registers and resolve_reference are the question's lookups (the same
 * ones a prefetched call came from);
 * bash, search_files and any unknown name go to the web chat's runTool over this question's disk.
 */
export async function runReaderTool(name: string, input: Record<string, unknown>, ctx: { lookups: () => Partial<TurnLookups>; disk: () => Disk; profile: Profile }): Promise<{ output: string; isError: boolean }> {
  // search_history, recall, read_registers and resolve_reference: core's dispatch over this question's lookups, as the web chat runs them.
  if (["search_history", "recall", "read_registers", "resolve_reference"].includes(name)) {
    const looked = runLookup(name, input, ctx.lookups());
    if (looked !== undefined) return { output: looked, isError: false };
  }
  if (STUBS[name]) return { output: notInEval(name), isError: true };
  // Loaded on the first shell call only, so recall and estimates don't load the web chat's shell.
  const { runTool } = await import("@beep/web/tools");
  // The shell's history command gets the question's own search and read, as the web chat's gets the chat's.
  const { search, read } = ctx.lookups();
  const run = await runTool(name, input, { history: [], search, read, profile: ctx.profile, disk: ctx.disk(), store: EMPTY_STORE, fetch: offline }).catch((e) => ({ output: String(e?.message ?? e), isError: true }));
  return { output: run.output, isError: run.isError };
}
