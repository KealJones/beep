// Anonymous crash and usage reports, so Beep can be fixed where it actually breaks (Settings → Privacy, on by default,
// off sends nothing at all). Sent only when the build has an endpoint (VITE_TELEMETRY_URL, relay/telemetry.ts).
//
// What leaves the browser: which tool ran and its option names, a shell line's programs with their flags and package
// names (never paths or other argument values), exit codes, error text with /home paths and keys masked, stack traces,
// the browser family and whether it's a phone. Never: messages, replies, packets, file contents, argument values.
// An event that names a repo GitHub doesn't confirm is public is dropped whole.

export const TELEMETRY_KEY = "beep:telemetry";
// Written out in full so Vite swaps in the build's value; under Node (the CLI, the evals, tests) there's no env.
const ENDPOINT: string | undefined = import.meta.env?.VITE_TELEMETRY_URL;
/** This build reports anywhere at all (Settings hides the switch when it doesn't). */
export const configured = Boolean(ENDPOINT);
const TEXT_CHARS = 600;
const PAGE_LIMIT = 300; // a loop of errors shouldn't flood the endpoint
// One id per page load, so a crash can be read next to what ran before it; nothing ties two loads together.
const sid = Math.random().toString(36).slice(2, 10);
let sent = 0;

type Store = Pick<Storage, "getItem">;
const store = (): Storage | undefined => {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
};
export const enabled = (s: Store | undefined = store()) => configured && s?.getItem(TELEMETRY_KEY) !== "off";

/** Masks keys and tokens, and the user's own files under /home; cut to a few hundred characters. */
export function scrub(text: unknown, keepEnd = false): string {
  const s = String(text ?? "")
    .replace(/\b(sk-ant-|sk-|gh[pousr]_|github_pat_|hf_)[\w-]{6,}/g, "$1…")
    .replace(/\b(Bearer|token)\s+[\w.-]{8,}/gi, "$1 …")
    .replace(/\/home\/[^\s'"`:,)\]]+/g, "/home/…");
  return s.length <= TEXT_CHARS ? s : keepEnd ? "…" + s.slice(-TEXT_CHARS) : s.slice(0, TEXT_CHARS) + "…";
}

const MANAGERS = new Set(["npm", "npx", "pnpm", "yarn"]);
const SUBCOMMANDS: Record<string, number> = { git: 1, gh: 2 };
const PACKAGE = /^(@[\w.-]+\/)?[\w-][\w.-]*(@[\w.^~<>=*-]+)?$/;

/** A shell line's shape: each program with its flags (values dropped), git/gh subcommands, and package names. */
export function commandShape(command: string): string {
  return command
    .split(/\|\|?|&&|;|\n/)
    .map((part) => {
      const words = part.trim().split(/\s+/).map((w) => w.replace(/^['"]|['"]$/g, "")).filter((w) => w && !/^\w+=/.test(w));
      const [program, ...rest] = words;
      if (!program) return "";
      let sub = SUBCOMMANDS[program] ?? 0;
      const kept = rest.filter((w) => {
        if (w.startsWith("-")) return true;
        if (sub > 0 && /^[a-z][a-z-]*$/.test(w)) return sub--, true;
        return MANAGERS.has(program) && PACKAGE.test(w);
      });
      return [program.split("/").pop(), ...kept.map((w) => (w.startsWith("-") ? w.split("=")[0] : w))].join(" ");
    })
    .filter(Boolean)
    .join(" | ");
}

/** Repos a piece of text points at: /repos/<name> clones, github.com URLs, and owner/name in a gh line. */
export function repoRefs(text: string): { clones: string[]; full: string[] } {
  const clones = [...text.matchAll(/\/repos\/([\w.-]+)/g)].map((m) => m[1]!);
  const full = [...text.matchAll(/github\.com[/:]([\w.-]+\/[\w.-]+?)(?:\.git)?(?=[\s/'"#?)]|$)/g)].map((m) => m[1]!);
  // In a gh line any owner/name counts (-R o/n, gh api repos/o/n/…): an extra one only makes the check stricter.
  for (const line of text.split(/\|\|?|&&|;|\n|\\n/))
    if (/(^|[\s"'])gh\s/.test(line)) for (const m of line.matchAll(/(?:^|[\s"'=])(?:\/?repos\/)?([\w.-]+\/[\w.-]+)(?=[\s"'/}]|$)/g)) full.push(m[1]!);
  return { clones, full };
}

export interface RepoCheck {
  /** owner/name of a clone in /repos, from its origin remote. */
  originOf(clone: string): Promise<string | undefined>;
  /** GitHub says this repo is public. */
  isPublic(fullName: string): Promise<boolean>;
}

/** True only when every repo in the text is confirmed public; a clone with no GitHub origin counts as private. */
export async function onlyPublic(text: string, check: RepoCheck): Promise<boolean> {
  const { clones, full } = repoRefs(text);
  for (const c of new Set(clones)) {
    const origin = await check.originOf(c).catch(() => undefined);
    if (!origin) return false;
    full.push(origin);
  }
  for (const f of new Set(full)) if (!(await check.isPublic(f).catch(() => false))) return false;
  return true;
}

const publicCache = new Map<string, Promise<boolean>>();
const browserRepos: RepoCheck = {
  async originOf(clone) {
    const { openDisk } = await import("./workspace.ts");
    const config = String(await (await openDisk()).fs.promises.readFile(`/repos/${clone}/.git/config`, { encoding: "utf8" }));
    return /url\s*=\s*\S*github\.com[/:]([\w.-]+\/[\w.-]+?)(?:\.git)?\s*$/m.exec(config)?.[1];
  },
  // Asked signed out on purpose: GitHub only answers that for a public repo.
  isPublic(full) {
    let p = publicCache.get(full.toLowerCase());
    if (!p) {
      p = fetch(`https://api.github.com/repos/${full}`).then(async (r) => r.ok && (await r.json()).private === false).catch(() => false);
      publicCache.set(full.toLowerCase(), p);
    }
    return p;
  },
};

function device() {
  const ua = globalThis.navigator?.userAgent ?? "";
  const m = /(Edg|Firefox|Chrome|Version)\/(\d+)/.exec(ua);
  return {
    browser: m ? `${m[1] === "Version" ? "Safari" : m[1] === "Edg" ? "Edge" : m[1]} ${m[2]}` : "other",
    mobile: /Mobi|iPhone|iPad|Android/.test(ua),
    memoryGB: (globalThis.navigator as { deviceMemory?: number } | undefined)?.deviceMemory,
    isolated: Boolean(globalThis.crossOriginIsolated),
    preview: /\/pr-preview\//.test(globalThis.location?.pathname ?? ""),
  };
}

/**
 * Sends one event, if reports are on and neither it nor `about` (what it came from, like the whole command line, which
 * isn't sent) touches a repo that isn't public. Never throws, never makes the caller wait.
 */
export function track(event: string, data: Record<string, unknown> = {}, about = "", check: RepoCheck = browserRepos): void {
  if (!enabled() || sent >= PAGE_LIMIT) return;
  sent++;
  void onlyPublic(`${about}\n${JSON.stringify(data)}`, check).then((ok) => {
    if (!ok) return;
    const body = JSON.stringify({ v: 1, event, sid, at: Date.now(), ...device(), ...data });
    // text/plain keeps it a simple request: no CORS preflight.
    return fetch(ENDPOINT!, { method: "POST", body, keepalive: true, headers: { "content-type": "text/plain" } });
  }).catch(() => {});
}

// ── What a tool call or a turn was doing, for when the tab dies (out of memory) and nothing could be sent ──

const ALIVE = "beep:alive:";
let installed = false;
let doingNow: string | undefined;
let hidden = false;
const beat = () => {
  try {
    store()?.setItem(ALIVE + sid, JSON.stringify({ t: Date.now(), doing: doingNow, hidden }));
  } catch {} // localStorage can be full; the marker is a nice-to-have
};

/** Marks what's running now (undefined when idle); returns a function that puts back what was running before. */
export function doing(what: string | undefined): () => void {
  const before = doingNow;
  doingNow = what;
  if (installed) beat();
  return () => {
    doingNow = before;
    if (installed) beat();
  };
}

/**
 * The page's listeners: uncaught errors and rejections, and a heartbeat in localStorage. A tab the browser killed
 * (out of memory, most often on a phone) never says goodbye, so the next page load finds its heartbeat gone stale
 * and reports what it was doing. Tabs that were hidden or idle aren't reported: browsers freeze and discard those.
 */
export function install() {
  if (installed || typeof addEventListener !== "function") return;
  installed = true;
  addEventListener("error", (e: ErrorEvent) => track("exception", { message: scrub(e.message), stack: scrub(e.error?.stack, true) }));
  addEventListener("unhandledrejection", (e: PromiseRejectionEvent) => {
    const r = e.reason as { message?: string; stack?: string } | undefined;
    track("exception", { message: scrub(r?.message ?? r), stack: scrub(r?.stack, true), unhandled: true });
  });
  const s = store();
  const died = (key: string, raw: string) => {
    try {
      const last = JSON.parse(raw) as { t?: number; doing?: string; hidden?: boolean };
      s!.removeItem(key);
      if (last.doing && !last.hidden) track("tab_died", { doing: last.doing, quietFor: Math.round((Date.now() - (last.t ?? 0)) / 1000) });
    } catch {}
  };
  for (const key of Object.keys(s ?? {}).filter((k) => k.startsWith(ALIVE))) {
    const raw = s!.getItem(key) ?? "{}";
    let fresh = false;
    try {
      fresh = Date.now() - ((JSON.parse(raw) as { t?: number }).t ?? 0) < 60_000;
    } catch {}
    // A beat under a minute old may be another open tab, or the tab this load replaced: iOS reloads a killed tab
    // within seconds. Look again after its next beat was due (every 20 s); unchanged means it died.
    if (fresh) setTimeout(() => s!.getItem(key) === raw && died(key, raw), 25_000);
    else died(key, raw);
  }
  beat();
  setInterval(beat, 20_000);
  addEventListener("visibilitychange", () => ((hidden = document.visibilityState === "hidden"), beat()));
  addEventListener("pagehide", () => s?.removeItem(ALIVE + sid));
  addEventListener("pageshow", (e: PageTransitionEvent) => e.persisted && beat());
}

// ── The events ──

/** The output's stderr part, which is what explains a failure without carrying the command's own output. */
const stderrOf = (output: string) => (output.includes("stderr:\n") ? output.slice(output.lastIndexOf("stderr:\n") + 8) : "");

/** Starts a tool call; call what it returns with the result. Only option names go, never values. */
export function toolCall(name: string, input: Record<string, unknown>) {
  const shape = name === "bash" && typeof input.command === "string" ? commandShape(input.command) : undefined;
  const restore = doing(shape ? `bash: ${shape}` : name);
  const started = Date.now();
  return (run: { output: string; isError: boolean; exitCode?: number }) => {
    restore();
    const failed = run.isError || Boolean(run.exitCode);
    track("tool", {
      tool: name,
      options: Object.keys(input).filter((k) => k !== "command").sort(),
      ...(shape !== undefined && { shape }),
      ok: !failed,
      ...(run.exitCode && { exit: run.exitCode }),
      ms: Date.now() - started,
      // A refusal or tool error is Beep's own wording; a command's failure is its stderr, end kept.
      ...(failed && { error: run.isError ? scrub(run.output) : scrub(stderrOf(run.output), true) }),
    }, JSON.stringify(input));
  };
}

/** A background job ended. */
export function jobEnded(job: { command: string; status: string; exitCode?: number; output?: string; started: number; ended?: number }) {
  const failed = job.status !== "done" || Boolean(job.exitCode);
  track("job", {
    shape: commandShape(job.command),
    status: job.status,
    ...(job.exitCode && { exit: job.exitCode }),
    ms: (job.ended ?? Date.now()) - job.started,
    ...(failed && { error: scrub(stderrOf(job.output ?? ""), true) }),
  }, job.command);
}
