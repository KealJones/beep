// package_info: what the npm registry says is the latest version of a package, beside the version the user's project
// uses. Before the model sees a message that asks about something that goes stale ("is there a newer vite", "should I
// bump typescript") and names one of the project's dependencies, the harness makes this call for it (messagePromptAsync),
// so the model reads the registry's answer instead of its training-time idea of "latest". The model can call it too,
// and the same function answers both. No models in the lookup: a static-embedding check on the sentence, the project's
// package.json and lockfile, and one GET per package. Private packages never reach the public registry.

import { cosine, type Embed } from "./embed.ts";
import type { FileIndex, FilesFs } from "./filesearch.ts";
import { sentencesFor } from "./intent.ts";

/** The tool's definition, the same in every entry point; packageInfo runs it. */
export const PACKAGE_TOOL = {
  name: "package_info",
  description: "The latest version of npm packages, from the npm registry, and the version the user's project uses. Check here before saying what's latest: your memory of it is out of date.",
  input_schema: {
    type: "object" as const,
    properties: { names: { type: "array", items: { type: "string" }, description: "Package names, as said or as npm spells them" } },
    required: ["names"],
  },
};

export const PACKAGES_PREFETCH_ID = "toolu_beep_prefetch_packages";

/**
 * How long the whole lookup may take (lockfiles and registry). One registry round trip measured 0.13-0.2 s from a
 * datacenter; 1.5 s leaves room for a slow phone connection, and a turn waits at most that long for it.
 */
export const PACKAGE_TIMEOUT_MS = 1500;
/** How long an answer is reused. Releases come days apart, and a turn shouldn't pay a round trip every message. */
export const PACKAGE_TTL_MS = 3 * 60 * 60_000;

const REGISTRY = "https://registry.npmjs.org/";
/** Hosts that serve the public npm registry (yarn v1 lockfiles resolve to its mirror). */
const PUBLIC_HOSTS = new Set(["registry.npmjs.org", "registry.yarnpkg.com"]);

// ---------- the project ----------

interface Dep {
  name: string;
  /** What package.json asks for: a range, or a workspace:, file:, git or npm: spec. */
  spec: string;
  /** The folder of the package.json that lists it. */
  dir: string;
}

export interface Project {
  /** Every dependency by name, from every package.json in the files (a name can sit in several). */
  deps: Map<string, Dep[]>;
  /** Names of local packages marked "private": true. */
  local: Set<string>;
  /** .npmrc registries by folder: "@scope" or "" (the default) to the registry URL. */
  npmrc: Map<string, Map<string, string>>;
}

const DEP_FIELDS = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"] as const;
const projects = new WeakMap<FileIndex, Project>();
const dirOf = (path: string) => path.slice(0, path.lastIndexOf("/")) || "/";

/** The dependencies in the user's files, read from the file index (cached per index, which only changes with the files). */
export function projectOf(index: FileIndex | undefined): Project | undefined {
  if (!index) return undefined;
  const have = projects.get(index);
  if (have) return have;
  const project: Project = { deps: new Map(), local: new Set(), npmrc: new Map() };
  for (const path of index.paths) {
    const base = path.slice(path.lastIndexOf("/") + 1);
    if (base === ".npmrc") project.npmrc.set(dirOf(path), parseNpmrc(index.fileLines(path)));
    if (base !== "package.json") continue;
    let json: Record<string, unknown>;
    try {
      json = JSON.parse(index.fileLines(path).join("\n"));
    } catch {
      continue;
    }
    if (json.private === true && typeof json.name === "string") project.local.add(json.name);
    for (const field of DEP_FIELDS) {
      const deps = json[field];
      if (!deps || typeof deps !== "object") continue;
      for (const [name, spec] of Object.entries(deps as Record<string, unknown>)) {
        const list = project.deps.get(name) ?? [];
        if (!list.some((d) => d.dir === dirOf(path))) list.push({ name, spec: String(spec), dir: dirOf(path) });
        project.deps.set(name, list);
      }
    }
  }
  projects.set(index, project);
  return project;
}

function parseNpmrc(lines: string[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const line of lines) {
    const m = /^\s*(?:(@[^:\s]+):)?registry\s*=\s*(\S+)/.exec(line);
    if (m) out.set(m[1] ?? "", m[2]!);
  }
  return out;
}

const hostOf = (url: string) => {
  try {
    return new URL(url).hostname;
  } catch {
    return "";
  }
};

/**
 * The registry npm would send a name to from this folder: the nearest .npmrc at or above it (then /home's, the
 * shell's home) with a registry for the name's scope, else the nearest with a default registry, else npm's.
 */
function registryFor(project: Project, name: string, dir: string): string {
  const scope = name.startsWith("@") ? name.slice(0, name.indexOf("/")) : "";
  const rcs: Map<string, string>[] = [];
  for (let d = dir; ; d = dirOf(d)) {
    const rc = project.npmrc.get(d);
    if (rc) rcs.push(rc);
    if (d === "/") break;
  }
  const home = project.npmrc.get("/home");
  if (home) rcs.push(home);
  return (scope && rcs.find((rc) => rc.has(scope))?.get(scope)) || rcs.find((rc) => rc.has(""))?.get("") || REGISTRY;
}

/** Why a dependency must not be looked up on the public registry, or "" when it may. */
function privateWhy(project: Project, name: string, spec: string, dir: string): string {
  if (project.local.has(name)) return "a private package in these files";
  if (/^(?:workspace|file|link|portal):/.test(spec)) return `a local package (${spec.slice(0, spec.indexOf(":"))}:)`;
  if (/^(?:git\+|git:|github:|gitlab:|bitbucket:|https?:)|^[\w.-]+\/[\w.-]+(?:#.*)?$/.test(spec)) return "installed from git or a URL";
  if (spec.startsWith("npm:")) return "an npm: alias"; // shortcut: an alias isn't followed to the package it names; follow it if aliases come up.
  if (!PUBLIC_HOSTS.has(hostOf(registryFor(project, name, dir)))) return "from a private registry (.npmrc)";
  return "";
}

// ---------- names ----------

const key = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
/** A scoped name's last part, which is how people say it: "model2vec" for "@minishlab/model2vec". */
const lastPart = (name: string) => name.slice(name.lastIndexOf("/") + 1);
/** npm's rules for a new package name: lowercase, URL-safe, an optional @scope/, at most 214 characters. */
export const validNpmName = (s: string) => s.length <= 214 && /^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/.test(s);

/** Edit distance with adjacent swaps counted as one edit ("vtie" is one from "vite"), stopping once it passes `max`. */
function distance(a: string, b: string, max: number): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev2: number[] = [];
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    let low = i;
    for (let j = 1; j <= b.length; j++) {
      let d = Math.min(prev[j]! + 1, row[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d = Math.min(d, prev2[j - 2]! + 1);
      row.push(d);
      low = Math.min(low, d);
    }
    if (low > max) return max + 1;
    prev2 = prev;
    prev = row;
  }
  return prev[b.length]!;
}

export interface NameMatch {
  /** The name as said or typed. */
  said: string;
  /** The dependency it resolves to, if any. */
  dep?: string;
  /** "exact" (spelling, case, punctuation, a scope's last part), "typo" (close enough to trust), "loose" (too far: look up both). */
  how?: "exact" | "typo" | "loose";
}

const forms = new WeakMap<Project, { exact: Map<string, string>; forms: { dep: string; form: string }[] }>();
/** Each dependency's spellings as keys: its whole name, then its last part (a whole name wins a clash). Cached per project. */
function formsOf(project: Project) {
  let f = forms.get(project);
  if (f) return f;
  const exact = new Map<string, string>();
  const list: { dep: string; form: string }[] = [];
  for (const whole of [true, false])
    for (const dep of project.deps.keys()) {
      const form = key(whole ? dep : lastPart(dep));
      if (!exact.has(form)) exact.set(form, dep);
      if (form.length >= 4 && !list.some((x) => x.dep === dep && x.form === form)) list.push({ dep, form });
    }
  forms.set(project, (f = { exact, forms: list }));
  return f;
}

/**
 * The dependency a name means. Exact once case, punctuation and spaces are dropped ("get hub" is "github"), on the
 * whole name or a scope's last part. Then a typo, one edit for a name of 6+ letters and two for 9+, with stretched
 * letters squashed first ("viiite"); shorter names have to be exact, since one edit from "react" is "reach". Then
 * "loose", within a third of the letters and at most three edits, which is too far to trust alone.
 */
export function resolveName(said: string, project: Project, exactOnly = false): NameMatch {
  const k = key(said);
  if (!k) return { said };
  const { exact, forms } = formsOf(project);
  const hit = exact.get(k) ?? exact.get(k.replace(/(.)\1{2,}/g, "$1"));
  if (hit) return { said, dep: hit, how: "exact" };
  if (exactOnly || k.length < 4) return { said };
  let best: { dep: string; d: number; len: number } | undefined;
  for (const { dep, form } of forms) {
    if (Math.abs(form.length - k.length) > 4) continue;
    const d = Math.min(distance(k, form, 4), distance(k.replace(/(.)\1+/g, "$1"), form, 4));
    if (!best || d < best.d || (d === best.d && form.length > best.len)) best = { dep, d, len: form.length };
  }
  if (!best) return { said };
  const len = Math.max(k.length, best.len);
  if ((best.d === 1 && best.len >= 6) || (best.d === 2 && best.len >= 9)) return { said, dep: best.dep, how: "typo" };
  // A loose match has to be one word that looks like a package name (a digit or a - . _ @ /), or is long and starts like
  // the dependency, so ordinary words near a short name ("reach" for react, "build" for esbuild) aren't taken for one.
  // A scoped name is its scope's package: never loosely another scope's.
  const nameLike = !/\s|^@/.test(said.trim()) && (/[\d./_-]/.test(said) || (k.length >= 6 && k[0] === key(lastPart(best.dep))[0]));
  // At most three edits: distance() returns 5 for "more than 4", which a third of a long name would let through.
  if (nameLike && best.d <= Math.min(3, Math.floor(len / 3))) return { said, dep: best.dep, how: "loose" };
  return { said };
}

/** Words of a sentence as names could be written in it: punctuation around a word dropped, "@scope/name" and "a.js" kept. */
const words = (text: string) =>
  text
    .split(/\s+/)
    .map((w) => w.replace(/^[^\w@]+|[^\w]+$/g, ""))
    .filter(Boolean);

/** Most words of a message the name scan reads; past this it's a paste, not a question about versions. */
const SCAN_WORDS = 120;

/** The dependencies a sentence names: each run of one to three words that resolves to one, longest first, never overlapping. */
export function namesIn(sentence: string, project: Project): NameMatch[] {
  const w = words(sentence).slice(0, SCAN_WORDS);
  const out: NameMatch[] = [];
  const used = new Set<number>();
  for (let n = 3; n >= 1; n--)
    for (let i = 0; i + n <= w.length; i++) {
      if (Array.from({ length: n }, (_, j) => i + j).some((j) => used.has(j))) continue;
      const said = w.slice(i, i + n).join(" ");
      // A run of several words only counts when it's exact ("get hub", "model 2 vec"): near misses there are a name
      // plus a word ("typescript is", "of typescript").
      const m = resolveName(said, project, n > 1);
      if (!m.dep || out.some((o) => o.dep === m.dep)) continue;
      out.push(m);
      for (let j = i; j < i + n; j++) used.add(j);
    }
  return out;
}

// ---------- is it about staleness ----------

// shortcut: hand-written example sentences, not a trained classifier, checked on 41 hand-written messages
// (evals/test/packages-gate.test.ts). Train a head like intent.ts's on labeled messages once real misses show up.
const STALE = [
  "what's the latest version of it",
  "is there a newer version of it",
  "should we upgrade it",
  "bump it to the newest release",
  "what's new in the latest release",
  "what changed in the changelog",
  "is it out of date",
  "did they ship a new release recently",
  "are we on the current version",
  "update it to latest",
  "any breaking changes in the new major version",
  "is our version deprecated",
  "are we behind on it",
  "how far behind are we",
];
const NOT_STALE = [
  "how do I use it",
  "it throws an error when I call it",
  "write a function that uses it",
  "import it in this file",
  "why is it slow",
  "explain how it works",
  "remove it from the project",
  "configure it for the browser",
  "add a test for it",
  "what does this option do",
  "it keeps crashing",
];
/**
 * How much closer a sentence (its names taken out) must sit to the stale examples than to the others, in cosine with
 * potion-base-8M. On the 40 messages in evals/test/packages-gate.test.ts (written along with it, so in-sample) every
 * stale one scored 0.25 or more and every other one 0.21 or less but one (0.3, "what's the latest on the react bug").
 * Low rather than high: a miss lets the model answer from memory, a false alarm costs one registry call and a few lines.
 */
export const STALE_MARGIN = 0.22;

const examples = new WeakMap<Embed, { stale: Float32Array[]; not: Float32Array[] }>();

/** How strongly a sentence asks about versions or releases: best cosine to a stale example minus best to a non-stale one. */
export function staleness(sentence: string, embed: Embed): number {
  let ex = examples.get(embed);
  if (!ex) examples.set(embed, (ex = { stale: STALE.map(embed), not: NOT_STALE.map(embed) }));
  const v = embed(sentence);
  const best = (list: Float32Array[]) => Math.max(...list.map((e) => cosine(v, e)));
  return best(ex.stale) - best(ex.not);
}

/** A sentence with the names it was found to say swapped for "it", so the check reads what's asked, not which package. */
export const withoutNames = (sentence: string, found: NameMatch[]) => found.reduce((t, m) => t.replace(m.said, "it"), sentence);

/**
 * The names to look up for a message, or none. Both halves have to hold: a sentence names a dependency of the project,
 * and with that name taken out it reads as asking about versions (the embedder; with no embedder there's no lookup).
 */
export function packagesToCheck(message: string, project: Project | undefined, embed: Embed | undefined): string[] {
  if (!project?.deps.size || !embed) return [];
  const names: string[] = [];
  for (const s of sentencesFor(message)) {
    const found = namesIn(s, project);
    if (!found.length || staleness(withoutNames(s, found), embed) < STALE_MARGIN) continue;
    for (const m of found) if (!names.includes(m.said)) names.push(m.said);
  }
  return names;
}

// ---------- versions in use ----------

type Lock = { path: string; version: (name: string, dir: string) => { version?: string; resolved?: string } };
const LOCKS = ["package-lock.json", "npm-shrinkwrap.json", "pnpm-lock.yaml", "yarn.lock"];

function lockOf(path: string, text: string): Lock {
  const lockDir = dirOf(path);
  if (path.endsWith(".json")) {
    const json = JSON.parse(text) as { packages?: Record<string, { version?: string; resolved?: string }>; dependencies?: Record<string, { version?: string; resolved?: string }> };
    return {
      path,
      version(name, dir) {
        const rel = dir === lockDir ? "" : `${dir.slice(lockDir.length + 1)}/`;
        return json.packages?.[`${rel}node_modules/${name}`] ?? json.packages?.[`node_modules/${name}`] ?? json.dependencies?.[name] ?? {};
      },
    };
  }
  // shortcut: pnpm and yarn lockfiles are read with one pattern each (the first entry for the name, no YAML parser),
  // so with two versions of a package installed this reports the first. Parse them properly if that comes up.
  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
  return {
    path,
    version(name) {
      const pnpm = new RegExp(`^\\s+'?${esc(name)}'?:\\n\\s+specifier: .*\\n\\s+version: '?([^\\s'(]+)`, "m").exec(text);
      if (pnpm) return { version: pnpm[1] };
      const yarn = new RegExp(`^"?${esc(name)}@[^\\n]*:\\n(?:\\s+.*\\n)*?\\s+version:? "?([^"\\s]+)"?(?:\\n(?:\\s+.*\\n)*?\\s+resolved:? "?([^"\\s#]+))?`, "m").exec(text);
      return yarn ? { version: yarn[1], ...(yarn[2] ? { resolved: yarn[2] } : {}) } : {};
    },
  };
}

/** The nearest lockfile at or above a folder, parsed; undefined when there's none or it can't be read. */
async function findLock(fs: Pick<FilesFs, "readFile">, dir: string, seen: Map<string, Promise<Lock | undefined>>): Promise<Lock | undefined> {
  for (let d = dir; ; d = dirOf(d)) {
    for (const name of LOCKS) {
      const path = `${d === "/" ? "" : d}/${name}`;
      // One that can't be read or parsed is the same as none.
      if (!seen.has(path)) seen.set(path, fs.readFile(path, "utf8").then((t) => lockOf(path, t)).catch(() => undefined));
      const lock = await seen.get(path);
      if (lock) return lock;
    }
    if (d === "/" || d === "") return undefined;
  }
}

// ---------- the registry ----------

interface Latest {
  version: string;
  /** The day it was published, when the registry says. */
  published?: string;
}

type Answer = { latest: Latest } | { missing: true };
export type PackageCache = Map<string, { at: number; answer: Answer }>;
/** Answers by package name, for this page or process. */
const CACHE: PackageCache = new Map();

/**
 * The latest version as the registry's own `latest` document has it (a few KB; the full document runs to megabytes for
 * a big package: 39 MB for vite). Its publish time isn't a documented field there.
 */
async function fetchLatest(name: string, doFetch: typeof fetch, signal: AbortSignal): Promise<Answer> {
  // A plain GET with no custom headers, so a browser sends it without a CORS preflight (the registry answers
  // OPTIONS with a 404); every answer, 404s too, carries access-control-allow-origin: *.
  const res = await doFetch(`${REGISTRY}${name.replace("/", "%2f")}/latest`, { signal });
  if (res.status === 404) return { missing: true };
  if (!res.ok) throw new Error(`the registry answered ${res.status}`);
  const doc = (await res.json()) as { version?: unknown; _npmOperationalInternal?: { tmp?: unknown } };
  if (typeof doc.version !== "string") throw new Error("the registry's answer had no version");
  // shortcut: the publish time comes from the upload's temp name (tmp/<name>_<version>_<ms>_<rand>), which matched
  // time[version] to the second on every package checked; it's undocumented, so a package without it gets no date.
  // The full document's time[] is the documented source, too big to fetch per turn.
  const ms = /_(\d{13})_[\d.]+$/.exec(String(doc._npmOperationalInternal?.tmp ?? ""))?.[1];
  return { latest: { version: doc.version, ...(ms ? { published: new Date(Number(ms)).toISOString().slice(0, 10) } : {}) } };
}

// ---------- the tool ----------

export interface PackageLookup {
  /** The project's dependencies (projectOf over the user's files). */
  project?: Project;
  /** Reads lockfiles; without it, versions come from package.json. */
  fs?: Pick<FilesFs, "readFile">;
  fetch: typeof fetch;
  /** The model's knowledge cutoff, "YYYY-MM" (the profile's knowledgeCutoff). */
  cutoff?: string;
  timeoutMs?: number;
  now?: () => number;
  cache?: PackageCache;
}

/** One line per name, the same however it's reached. */
interface Row {
  label: string;
  /** The registry name to look up, when it may be. */
  lookup?: string;
  /** Why it isn't looked up. */
  skip?: string;
  uses?: string;
}

/**
 * What to say for each name and which names go to the registry: matched to a dependency (a loose match also looks up
 * the name as typed, labeled apart), with what the project uses and anything private held back.
 */
async function rowsFor(names: string[], ctx: PackageLookup, deadline: Promise<void>): Promise<Row[]> {
  const project = ctx.project ?? { deps: new Map(), local: new Set(), npmrc: new Map() };
  const locks = new Map<string, Promise<Lock | undefined>>();
  const usesOf = async (dep: string): Promise<{ uses: string; skip: string }> => {
    const parts: string[] = [];
    let skip = "";
    for (const d of project.deps.get(dep) ?? []) {
      const lock = ctx.fs && !/^(?:workspace|file|link|portal):/.test(d.spec) ? await Promise.race([findLock(ctx.fs, d.dir, locks), deadline.then(() => undefined)]) : undefined;
      let entry: { version?: string; resolved?: string } = {};
      try {
        entry = lock?.version(dep, d.dir) ?? {};
      } catch {
        // A lockfile that doesn't read as expected is the same as none.
      }
      if (entry.resolved && !PUBLIC_HOSTS.has(hostOf(entry.resolved))) skip ||= "from a private registry (lockfile)";
      skip ||= privateWhy(project, dep, d.spec, d.dir);
      parts.push(entry.version ? `${entry.version} (${lock!.path})` : `${d.spec} (${d.dir === "/" ? "" : d.dir}/package.json)`);
    }
    return { uses: parts.length ? `this project uses ${[...new Set(parts)].join(", ")}` : "", skip };
  };
  const asTyped = (said: string, label: string): Row => {
    const name = said.trim().toLowerCase();
    if (!validNpmName(name)) return { label, skip: "not a valid npm package name" };
    // Not a dependency, so it has no folder: any .npmrc in the files that sends its scope (or everything) elsewhere holds it back.
    const elsewhere = [...project.npmrc.keys()].some((dir) => !PUBLIC_HOSTS.has(hostOf(registryFor(project, name, dir))));
    const why = project.local.has(name) ? "a private package in these files" : elsewhere ? "from a private registry (.npmrc)" : "";
    return why ? { label, skip: why } : { label, lookup: name };
  };
  const rows: Row[] = [];
  for (const said of names) {
    const m = resolveName(said, project);
    if (!m.dep) {
      rows.push(asTyped(said, `${said.trim()} (not a dependency here)`));
      continue;
    }
    const { uses, skip } = await usesOf(m.dep);
    if (m.how === "loose") rows.push(asTyped(said, `"${said.trim()}" as typed`));
    const label = m.how === "loose" ? `${m.dep} (the closest dependency to "${said.trim()}")` : m.dep;
    rows.push(skip ? { label, skip, uses } : { label, lookup: m.dep, uses });
  }
  return rows;
}

const afterCutoff = (published: string | undefined, cutoff: string | undefined) => (published && cutoff && published.slice(0, 7) > cutoff ? ", after your training cutoff" : "");

function knowledgeLine(cutoff: string | undefined): string {
  return cutoff
    ? `Your training data runs to about ${cutoff}, so anything released since is news to you: go by these lines, not memory.`
    : "These come from the npm registry just now and may be newer than anything you learned in training: go by them, not memory.";
}

/**
 * The package_info tool: one line per name, then one about how old the model's knowledge is. Never throws. Lockfile
 * reads and registry calls together get `timeoutMs`; a lookup that fails or runs out of time says so on its line.
 * Answers are cached by name for PACKAGE_TTL_MS, so the same names in the same turn give the same text.
 */
export async function packageInfo(names: unknown, ctx: PackageLookup): Promise<string> {
  return (await startPackageInfo(names, ctx))();
}

/**
 * packageInfo in two steps: this resolves once the lockfiles are read and the registry calls are started, and the
 * function it gives waits for them. messagePromptAsync builds the packet in between. A browser's fetch goes out at
 * once, so there the wait and the build overlap; Node's fetch only connects when the event loop next turns, so in the
 * CLI they run one after the other (measured: the same total either way).
 */
export async function startPackageInfo(names: unknown, ctx: PackageLookup): Promise<() => Promise<string>> {
  const list = (Array.isArray(names) ? names : [names]).map((n) => (typeof n === "string" ? n.trim() : "")).filter(Boolean);
  if (!list.length) return async () => "No names given: pass the packages to look up.";
  const now = ctx.now ?? Date.now;
  const cache = ctx.cache ?? CACHE;
  const abort = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<void>((done) => (timer = setTimeout(() => (abort.abort(), done()), ctx.timeoutMs ?? PACKAGE_TIMEOUT_MS)));
  let rows: Row[];
  try {
    rows = await rowsFor(list, ctx, deadline);
  } catch {
    rows = list.map((said) => ({ label: said, skip: "the project's files couldn't be read" }));
  }
  const ask = (name: string): Promise<Answer | string> => {
    const hit = cache.get(name);
    if (hit && now() - hit.at < PACKAGE_TTL_MS) return Promise.resolve(hit.answer);
    return fetchLatest(name, ctx.fetch, abort.signal).then(
      (answer) => (cache.set(name, { at: now(), answer }), answer),
      (e: unknown) => (abort.signal.aborted ? "timed out" : e instanceof Error && e.message.startsWith("the registry") ? e.message : "couldn't reach the registry"),
    );
  };
  // The deadline aborts in the same tick it resolves, so a lockfile read cut short (its private check unread) never
  // goes on to the registry.
  const timedOut = abort.signal.aborted;
  const answers = rows.map((r) => (r.lookup && !timedOut ? ask(r.lookup) : Promise.resolve(undefined)));
  return async () => {
    const got = await Promise.all(answers.map((a) => Promise.race([a, deadline.then(() => "timed out" as const)])));
    clearTimeout(timer);
    const lines = rows.map((r, i) => {
      const a = got[i];
      const uses = r.uses ? `; ${r.uses}` : "";
      if (r.skip) return `${r.label}: ${r.skip}, so not looked up on npm${uses}.`;
      if (timedOut && r.lookup) return `${r.label}: the npm lookup failed (timed out), so check before going by memory${uses}.`;
      if (typeof a === "string") return `${r.label}: the npm lookup failed (${a}), so check before going by memory${uses}.`;
      if (!a || "missing" in a) return `${r.label}: not on npm${uses}.`;
      const { version, published } = a.latest;
      return `${r.label}: latest ${version}${published ? ` (published ${published}${afterCutoff(published, ctx.cutoff)})` : ""}${uses}.`;
    });
    return [...lines, knowledgeLine(ctx.cutoff)].join("\n");
  };
}
