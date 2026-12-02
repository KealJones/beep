// A stand-in for StackBlitz's WebContainer in Node: files in a Map, and programs the test writes as functions.
import type { NodeBox } from "../src/realnode.ts";

export interface FakeRun {
  program: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  stdin: string;
}
/** What a fake program does: write output, change files, and return an exit code (or never, until killed). */
export type Program = (run: FakeRun, box: FakeBox, out: (s: string) => void) => Promise<number> | "hang";

export class FakeBox implements NodeBox {
  workdir = "/home/beep";
  path = "/usr/local/bin:/bin";
  files = new Map<string, Uint8Array>();
  dirs = new Set<string>([""]);
  runs: FakeRun[] = [];
  /** Every write into the container, by path. */
  writes: string[] = [];
  killed = 0;
  programs: Record<string, Program>;
  constructor(programs: Record<string, Program> = {}) {
    this.programs = programs;
  }

  private portListeners = new Set<(port: number, type: "open" | "close", url: string) => void>();
  on(_event: "port", listener: (port: number, type: "open" | "close", url: string) => void) {
    this.portListeners.add(listener);
    return () => void this.portListeners.delete(listener);
  }
  /** A server in the box opens or closes a port. */
  port(port: number, type: "open" | "close", url = `https://box--${port}.example`) {
    for (const l of this.portListeners) l(port, type, url);
  }

  text(p: string) {
    const f = this.files.get(p);
    return f ? new TextDecoder().decode(f) : undefined;
  }
  put(p: string, text: string) {
    this.files.set(p, new TextEncoder().encode(text));
    for (let d = p.slice(0, p.lastIndexOf("/")); d; d = d.slice(0, Math.max(0, d.lastIndexOf("/")))) this.dirs.add(d);
  }

  fs = {
    readdir: async (path: string) => {
      const pre = path ? path + "/" : "";
      if (!this.dirs.has(path)) throw Object.assign(new Error(`ENOENT ${path}`), { code: "ENOENT" });
      const names = new Map<string, boolean>();
      for (const d of this.dirs) if (d.startsWith(pre) && d !== path && !d.slice(pre.length).includes("/")) names.set(d.slice(pre.length), true);
      for (const f of this.files.keys()) if (f.startsWith(pre) && !f.slice(pre.length).includes("/")) names.set(f.slice(pre.length), false);
      return [...names].map(([name, dir]) => ({ name, isFile: () => !dir, isDirectory: () => dir }));
    },
    readFile: async (path: string) => {
      const f = this.files.get(path);
      if (!f) throw Object.assign(new Error(`ENOENT ${path}`), { code: "ENOENT" });
      return f;
    },
    writeFile: async (path: string, data: Uint8Array) => {
      if (path.startsWith("/")) throw new Error("paths are relative to the workdir");
      if (!this.dirs.has(path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "")) throw Object.assign(new Error(`ENOENT ${path}`), { code: "ENOENT" });
      this.files.set(path, new Uint8Array(data));
      this.writes.push(path);
    },
    mkdir: async (path: string) => {
      for (let d = path; d; d = d.slice(0, Math.max(0, d.lastIndexOf("/")))) this.dirs.add(d);
      return path;
    },
    rm: async (path: string) => {
      this.files.delete(path);
      for (const k of [...this.files.keys()]) if (k.startsWith(path + "/")) this.files.delete(k);
      for (const d of [...this.dirs]) if (d === path || d.startsWith(path + "/")) this.dirs.delete(d);
    },
  };

  async spawn(program: string, args: string[], o: { cwd?: string; env?: Record<string, string> }) {
    let send!: (s: string) => void;
    let close!: () => void;
    const output = new ReadableStream<string>({
      start(c) {
        send = (s) => c.enqueue(s);
        close = () => {
          try {
            c.close();
          } catch {
            // Closed already.
          }
        };
      },
    });
    const run: FakeRun = { program, args, cwd: o.cwd ?? "", env: o.env ?? {}, stdin: "" };
    this.runs.push(run);
    const input = new WritableStream<string>({ write: (s) => void (run.stdin += s) });
    const prog = this.programs[program];
    if (!prog) throw new Error(`${program}: not found`);
    let killed!: () => void;
    const exit = new Promise<number>((resolve) => {
      killed = () => (close(), resolve(137));
      // Let stdin arrive first, as it would.
      setTimeout(async () => {
        const r = prog(run, this, send);
        if (r === "hang") return;
        const code = await r;
        close();
        resolve(code);
      }, 5);
    });
    return { output, input, exit, kill: () => (this.killed++, killed()) };
  }
}
