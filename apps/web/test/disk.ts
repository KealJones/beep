// A stand-in for the browser's LightningFS in Node: Node's own fs, rooted in a temp folder, so "/home/x" is <tmp>/home/x.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as git from "isomorphic-git";
import type { Disk } from "../src/workspace.ts";

export function tempDisk(): Disk & { root: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "beep-disk-"));
  const promises = new Proxy(fs.promises, {
    get: (t, k) => {
      const f = (t as unknown as Record<string | symbol, unknown>)[k];
      const at = (p: unknown) => (typeof p === "string" ? path.join(root, p) : p);
      if (k === "rename") return (from: string, to: string) => t.rename(at(from) as string, at(to) as string);
      return typeof f === "function" ? (p: unknown, ...rest: unknown[]) => f.call(t, at(p), ...rest) : f;
    },
  });
  return { root, fs: { promises } as unknown as Disk["fs"], git, http: {} };
}
