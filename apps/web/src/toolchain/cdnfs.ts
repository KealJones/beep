/**
 * node_modules without a node_modules folder: the layout's packages (pins.ts) read straight from a CDN. A package's
 * file list comes from jsDelivr's API once, then each file from cdn.jsdelivr.net (unpkg.com if that fails), at the
 * exact version the layout pins. Paths inside a workspace link point back at the shell's own files (redirect).
 *
 * Sync reads (tsc, readFileSync in node) use the sync fetcher, a sync XMLHttpRequest in the Worker; async reads
 * (esbuild's plugin) use fetch, so they run side by side. Both share one cache per run.
 */

import { dirOf, JSDELIVR, listUrl, nameAt, ownerOf, rawUrl, resolveUrl, UNPKG, type Layout, type Pkg } from "./pins.ts";

export type Resp = { status: number; body: Uint8Array };
export interface Io {
  getSync?(url: string): Resp | null;
  get?(url: string): Promise<Resp | null>;
}
export type CdnStat = { dir: boolean; size: number };
type Listing = { files: Map<string, number>; dirs: Set<string> };

const text = (b: Uint8Array) => new TextDecoder().decode(b);
const unreachable = (what: string) => Object.assign(new Error(`EIO: couldn't reach the CDN for ${what}`), { code: "EIO" });

/** A package's files from jsDelivr's flat list (`{files: [{name: "/a/b.js", size}]}`) or unpkg's ?meta. */
export function parseListing(json: string): Listing {
  const j = JSON.parse(json) as { files?: { name?: string; path?: string; size?: number; type?: string; files?: unknown[] }[] };
  const files = new Map<string, number>();
  const walk = (list: { name?: string; path?: string; size?: number; type?: string; files?: unknown[] }[]) => {
    for (const f of list) {
      if (f.type === "directory" && f.files) walk(f.files as typeof list);
      else if (f.type !== "directory") files.set(String(f.name ?? f.path).replace(/^\/+/, ""), f.size ?? 0);
    }
  };
  walk(j.files ?? []);
  const dirs = new Set<string>();
  for (const f of files.keys()) for (let d = f; d.includes("/"); ) dirs.add((d = d.slice(0, d.lastIndexOf("/"))));
  return { files, dirs };
}

export class CdnFs {
  readonly layout: Layout;
  private io: Io;
  private listings = new Map<string, Listing>();
  private data = new Map<string, Uint8Array | null>();
  private pending = new Map<string, Promise<unknown>>();
  /** Folders that only exist because packages sit in them: node_modules and @scope folders, by path → names. */
  private vdirs = new Map<string, Set<string>>();
  /** With no lockfile, a package nobody pinned is looked up (latest) the first time something asks for it. */
  readonly auto: boolean;
  /** What auto pinned, name → version ("" when it isn't on npm). */
  readonly adopted = new Map<string, string>();
  /** Requests made, for the run's summary. */
  requests = 0;

  constructor(layout: Layout, io: Io, opts: { auto?: boolean } = {}) {
    this.layout = { ...layout, packages: { ...layout.packages } };
    this.io = io;
    this.auto = Boolean(opts.auto);
    for (const dir of Object.keys(this.layout.packages)) this.addDir(dir);
  }

  private addDir(dir: string) {
    for (let d = dir; d.includes("/node_modules"); d = dirOf(d)) {
      const parent = dirOf(d);
      const names = this.vdirs.get(parent) ?? new Set();
      names.add(d.slice(parent.length + 1));
      this.vdirs.set(parent, names);
      if (parent.endsWith("/node_modules") && !this.layout.packages[parent.slice(0, -13)] && !parent.slice(0, -13).includes("/node_modules")) break;
    }
  }

  /** Whether a path is in node_modules (so this answers for it, not the shell's files). */
  covers(p: string) {
    return /\/node_modules(\/|$)/.test(p);
  }

  /** Inside a linked package (a workspace), the same path in the folder it links to. */
  redirect(p: string): string | null {
    const o = this.owner(p);
    return o?.pkg.link ? (o.rel ? `${o.pkg.link}/${o.rel}` : o.pkg.link) : null;
  }

  private owner(p: string) {
    const o = ownerOf(this.layout, p);
    if (o || !this.auto) return o;
    // No lockfile: a top-level package nobody pinned gets latest, once.
    const m = /^(.*\/node_modules)\/((?:@[^/]+\/)?[^/@][^/]*)(?:\/|$)/.exec(p);
    if (!m || m[1] !== `${this.layout.root === "/" ? "" : this.layout.root}/node_modules` || this.adopted.has(m[2]!) || !this.io.getSync) return null;
    const name = m[2]!;
    const r = this.io.getSync(resolveUrl(name, "latest"));
    const v = r && r.status === 200 ? (JSON.parse(text(r.body)) as { version?: string }).version : null;
    this.adopted.set(name, v ?? "");
    if (!v) return null;
    this.adopt(name, v);
    return ownerOf(this.layout, p);
  }

  /** Adds a package at the top of the tree (no lockfile: pinned on first use). */
  adopt(name: string, version: string) {
    const dir = `${this.layout.root === "/" ? "" : this.layout.root}/node_modules/${name}`;
    this.layout.packages[dir] ??= { name, version };
    this.addDir(dir);
  }

  /** The pinned package at a folder, if any. */
  pkgAt(dir: string): Pkg | undefined {
    return this.layout.packages[dir];
  }

  private listingFrom(r: Resp | null, pkg: Pkg, dir: string): Listing {
    if (!r) throw unreachable(`${pkg.name}@${pkg.version}`);
    if (r.status !== 200) throw Object.assign(new Error(`ENOENT: ${pkg.name}@${pkg.version} isn't on the CDN (HTTP ${r.status}), ${dir}`), { code: "ENOENT" });
    return parseListing(text(r.body));
  }

  private listingSync(dir: string, pkg: Pkg): Listing {
    let l = this.listings.get(dir);
    if (l) return l;
    if (!this.io.getSync) throw new Error("no sync fetch here");
    this.requests++;
    let r = this.io.getSync(listUrl(pkg.name, pkg.version));
    if (!r || r.status >= 500) r = this.io.getSync(`${rawUrl(pkg.name, pkg.version, "", UNPKG)}/?meta`);
    l = this.listingFrom(r, pkg, dir);
    this.listings.set(dir, l);
    return l;
  }

  private async listingAsync(dir: string, pkg: Pkg): Promise<Listing> {
    const have = this.listings.get(dir);
    if (have) return have;
    const key = `list:${dir}`;
    if (!this.pending.has(key))
      this.pending.set(key, (async () => {
        if (!this.io.get) return this.listingSync(dir, pkg);
        this.requests++;
        let r = await this.io.get(listUrl(pkg.name, pkg.version));
        if (!r || r.status >= 500) r = await this.io.get(`${rawUrl(pkg.name, pkg.version, "", UNPKG)}/?meta`);
        const l = this.listingFrom(r, pkg, dir);
        this.listings.set(dir, l);
        return l;
      })());
    return (await this.pending.get(key)) as Listing;
  }

  private statWith(p: string, l: Listing | null, o: { dir: string; rel: string } | null): CdnStat | null {
    if (this.vdirs.has(p)) return { dir: true, size: 0 };
    if (!o || !l) return null;
    if (!o.rel) return { dir: true, size: 0 };
    const size = l.files.get(o.rel);
    if (size !== undefined) return { dir: false, size };
    return l.dirs.has(o.rel) ? { dir: true, size: 0 } : null;
  }

  private readdirWith(p: string, l: Listing | null, o: { rel: string } | null): string[] | null {
    const names = new Set(this.vdirs.get(p) ?? []);
    if (l && o) {
      const pre = o.rel ? o.rel + "/" : "";
      for (const f of [...l.files.keys(), ...l.dirs]) if (f.startsWith(pre) && f.length > pre.length) names.add(f.slice(pre.length).split("/")[0]!);
    }
    if (!names.size && !(o && l && (!o.rel || l.dirs.has(o.rel))) && !this.vdirs.has(p)) return null;
    return [...names].sort();
  }

  statSync(p: string): CdnStat | null {
    const o = this.owner(p);
    if (o?.pkg.link) return null;
    return this.statWith(p, o ? this.listingSync(o.dir, o.pkg) : null, o);
  }

  async stat(p: string): Promise<CdnStat | null> {
    const o = this.owner(p);
    if (o?.pkg.link) return null;
    return this.statWith(p, o ? await this.listingAsync(o.dir, o.pkg) : null, o);
  }

  readdirSync(p: string): string[] | null {
    const o = this.owner(p);
    return this.readdirWith(p, o && !o.pkg.link ? this.listingSync(o.dir, o.pkg) : null, o);
  }

  async readdir(p: string): Promise<string[] | null> {
    const o = this.owner(p);
    return this.readdirWith(p, o && !o.pkg.link ? await this.listingAsync(o.dir, o.pkg) : null, o);
  }

  readFileSync(p: string): Uint8Array | null {
    if (this.data.has(p)) return this.data.get(p)!;
    const o = this.owner(p);
    if (!o || o.pkg.link || !o.rel) return null;
    const l = this.listingSync(o.dir, o.pkg);
    if (!l.files.has(o.rel)) return null;
    this.requests++;
    let r = this.io.getSync!(rawUrl(o.pkg.name, o.pkg.version, o.rel, JSDELIVR));
    if (!r || r.status !== 200) r = this.io.getSync!(rawUrl(o.pkg.name, o.pkg.version, o.rel, UNPKG));
    if (!r) throw unreachable(`${o.pkg.name}@${o.pkg.version}/${o.rel}`);
    const body = r.status === 200 ? r.body : null;
    this.data.set(p, body);
    return body;
  }

  async readFile(p: string): Promise<Uint8Array | null> {
    if (this.data.has(p)) return this.data.get(p)!;
    const o = this.owner(p);
    if (!o || o.pkg.link || !o.rel) return null;
    const l = await this.listingAsync(o.dir, o.pkg);
    if (!l.files.has(o.rel)) return null;
    const key = `file:${p}`;
    if (!this.pending.has(key))
      this.pending.set(key, (async () => {
        if (!this.io.get) return this.readFileSync(p);
        this.requests++;
        let r = await this.io.get(rawUrl(o.pkg.name, o.pkg.version, o.rel, JSDELIVR));
        if (!r || r.status !== 200) r = await this.io.get(rawUrl(o.pkg.name, o.pkg.version, o.rel, UNPKG));
        if (!r) throw unreachable(`${o.pkg.name}@${o.pkg.version}/${o.rel}`);
        const body = r.status === 200 ? r.body : null;
        this.data.set(p, body);
        return body;
      })());
    return (await this.pending.get(key)) as Uint8Array | null;
  }

  /** The package folder name for a node_modules path's package (for messages). */
  static nameOf(dir: string) {
    return nameAt(dir);
  }
}

/** The Worker's fetchers: a sync XMLHttpRequest (allowed in Workers) and fetch. */
export function browserIo(): Io {
  return {
    getSync(url) {
      try {
        const x = new XMLHttpRequest();
        x.open("GET", url, false);
        x.responseType = "arraybuffer";
        x.send();
        return { status: x.status, body: new Uint8Array(x.response as ArrayBuffer) };
      } catch {
        return null;
      }
    },
    async get(url) {
      try {
        const r = await fetch(url);
        return { status: r.status, body: new Uint8Array(await r.arrayBuffer()) };
      } catch {
        return null;
      }
    },
  };
}
