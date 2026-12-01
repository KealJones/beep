// The parity check's page: Beep's real bash tool (tools.ts) on the browser's disk, driven over CDP by browser.mjs.
import { PROFILES } from "@beep/core";
import { runTool } from "../../src/tools.ts";
import { mkdirp, rmrf } from "../../src/gitops.ts";
import { openDisk } from "../../src/workspace.ts";

const ctx = { history: [], profile: PROFILES.claude, store: localStorage, approve: async () => true };
const w = window as unknown as Record<string, unknown>;

/** Runs a line in the shell: stdout, stderr and the exit code apart (stderr goes through a file to keep them apart). */
w.sh = async (command: string, cwd = "/home") => {
  const t0 = performance.now();
  const r = await runTool("bash", { command: `cd ${cwd} && ( ${command}\n) 2>/tmp/.parity-err; echo "__exit $?"` }, ctx as never);
  const m = /__exit (\d+)\n?$/.exec(r.output);
  const stdout = m ? r.output.slice(0, m.index) : r.output;
  const err = await runTool("bash", { command: "cat /tmp/.parity-err; rm -f /tmp/.parity-err" }, ctx as never);
  return { stdout, stderr: err.output === "(no output)" ? "" : err.output, exit: m ? Number(m[1]) : -1, ms: Math.round(performance.now() - t0) };
};

/** Writes files (base64) onto the disk, making folders as needed. */
w.putFiles = async (files: { path: string; b64: string }[]) => {
  const disk = await openDisk();
  for (const f of files) {
    await mkdirp(disk.fs, f.path.slice(0, f.path.lastIndexOf("/")));
    const bin = atob(f.b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    await disk.fs.promises.writeFile(f.path, bytes);
  }
  await disk.fs.promises.flush?.();
  return files.length;
};

w.wipe = async (dir: string) => {
  const disk = await openDisk();
  await rmrf(disk.fs, dir);
  await disk.fs.promises.flush?.();
};

/** Files under a folder with their sizes, like real.mjs's listFiles. */
w.listFiles = async (dir: string) => {
  const disk = await openDisk();
  const out: { path: string; size: number }[] = [];
  const walk = async (d: string) => {
    for (const n of await disk.fs.promises.readdir(d).catch(() => [] as string[])) {
      const p = `${d}/${n}`;
      const s = await disk.fs.promises.stat(p);
      if (s.isDirectory()) await walk(p);
      else out.push({ path: p.slice(dir.length + 1), size: s.size });
    }
  };
  await walk(dir);
  return out.sort((a, b) => a.path.localeCompare(b.path));
};
w.ready = true;
