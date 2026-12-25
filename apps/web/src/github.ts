// Save the chat to a private GitHub repo, the way Squiggle does: sign in with GitHub's device flow through
// Squiggle's relay (github.com's login endpoints send no CORS headers), then write files with the REST API.
// One commit per sync: each day as readable markdown, and each exchange as JSON with its exact packet.
// No DOM here, so the test can run it in Node with a fake fetch.

import { byDay, dayOf, isDayId, isTurnId, legacyTurn, mergeTurns, type CallGist, type CostCall, type LogTurn, type Task } from "@beep/core";
import { replyText, rounds, trimSteps, type Step } from "./chat.ts";

// shortcut: borrows Squiggle's relay and GitHub App (it already allows kealjones.com); give Beep its own
// App and relay if it should show its own name on the GitHub sign-in page.
export const RELAY = "https://squiggle-relay.kealjones.workers.dev/api";
export const INSTALL_URL = "https://github.com/apps/squiggle-github/installations/new";
export const REPO_NAME = "beep-chats";
export const NEW_REPO_URL = `https://github.com/new?name=${REPO_NAME}&visibility=private&description=Beep%20chats`;
const REST = "https://api.github.com";
export const AUTH_KEY = "beep:github";
export const REPO_KEY = "beep:github-repo";
/** IDs of the messages whose exchange is in the repo, so a sync only sends what's new. */
export const SYNCED_KEY = "beep:github-synced-ids";
/** Before the turn log: day id → how many of its turns were in the repo. Read once into SYNCED_KEY; old builds may still write it. */
export const OLD_SYNCED_KEY = "beep:github-synced";
const MARKER = ".beep.json";
/** Chats repos set up before the rename carry this marker instead. */
const OLD_MARKER = ".long-con.json";

export interface Auth {
  access_token: string;
  refresh_token?: string | null;
  expires_at?: number | null;
}
export interface Repo {
  owner: string;
  name: string;
  branch: string;
}
/** The packet store as the page keeps it: one entry per message, keyed by its turn ID ("<day>#<index>" before the turn log). */
export type Packets = Record<string, { text: string; tokens: number; prefetch?: Step[]; steps?: Step[]; model?: string; raw?: number; calls?: CostCall[]; context?: number; log?: CallGist[]; task?: Task }>;

/** The packet always opens with the history notice; a packet of that line alone found nothing. */
import { packetEmpty } from "@beep/core";
export { packetEmpty };

/** "packet · 58 tokens · plus the last 1 turn sent raw", or "no packet · 0 tokens · …" when it found nothing and none was sent. */
export function packetLabel(p: Packets[string]): string {
  const raw = p.raw === undefined ? "" : p.raw ? ` · plus the last ${p.raw} ${p.raw === 1 ? "turn" : "turns"} sent raw` : " · no turns sent raw";
  // Older turns saved a notice-only packet that was still sent; newer ones save "" for none sent.
  const n = p.prefetch?.length ?? 0;
  const head = !p.text && !n ? "no packet · 0 tokens" : p.text && packetEmpty(p.text) && !n ? "empty packet, nothing older matched" : `packet · ${p.tokens} tokens`;
  return head + (n ? ` · ${n} tool ${n === 1 ? "call" : "calls"}` : "") + raw;
}

export interface Env {
  /** `reload` reads a key again after another tab changed it (vault.ts). */
  store: Pick<Storage, "getItem" | "setItem" | "removeItem"> & { reload?(key: string): Promise<void>; sealed?(): Promise<boolean> };
  fetch?: typeof fetch;
}

const read = <T>(env: Env, key: string): T | null => {
  try {
    return JSON.parse(env.store.getItem(key) ?? "null");
  } catch {
    return null;
  }
};
const write = (env: Env, key: string, value: unknown) => env.store.setItem(key, JSON.stringify(value));

export const signedIn = (env: Env) => Boolean(read<Auth>(env, AUTH_KEY));
export const savedRepo = (env: Env) => read<Repo>(env, REPO_KEY);
export function signOut(env: Env) {
  env.store.removeItem(AUTH_KEY);
}

async function relay(env: Env, path: string, body: unknown = {}) {
  const res = await (env.fetch ?? fetch)(RELAY + path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok && !data.error) data.error = `HTTP ${res.status}`;
  return data;
}

/** Step 1: a code for the person to enter at verification_uri. */
export async function startSignIn(env: Env): Promise<{ device_code: string; user_code: string; verification_uri: string; interval?: number; expires_in?: number }> {
  const d = await relay(env, "/auth/device");
  if (d.error) throw new Error(d.error_description || d.error);
  return d;
}

/** Step 2: wait until they approve on github.com. */
export async function finishSignIn(env: Env, flow: { device_code: string; interval?: number; expires_in?: number }, signal?: AbortSignal, sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))) {
  let interval = Math.max(5, flow.interval ?? 5) * 1000;
  const deadline = Date.now() + (flow.expires_in ?? 900) * 1000;
  while (Date.now() < deadline) {
    if (signal?.aborted) throw new Error("Sign-in cancelled.");
    await sleep(interval);
    const t = await relay(env, "/auth/token", { device_code: flow.device_code });
    if (t.access_token) return saveTokens(env, t);
    if (t.error === "authorization_pending") continue;
    if (t.error === "slow_down") {
      interval += 5000;
      continue;
    }
    throw new Error(t.error_description || t.error || "Sign-in failed.");
  }
  throw new Error("The sign-in code expired. Try again.");
}

function saveTokens(env: Env, t: { access_token: string; refresh_token?: string; expires_in?: number }) {
  write(env, AUTH_KEY, { access_token: t.access_token, refresh_token: t.refresh_token ?? null, expires_at: t.expires_in ? Date.now() + t.expires_in * 1000 : null });
}

async function token(env: Env): Promise<string> {
  const auth = read<Auth>(env, AUTH_KEY);
  if (!auth) throw new Error("Sign in to GitHub in Settings first.");
  if (!stale(auth)) return auth.access_token;
  // A refresh token works once, so one call, in one tab, uses it and the rest take what it got.
  const locks = globalThis.navigator?.locks;
  return locks ? locks.request("beep-github-refresh", () => refresh(env)) : (refreshing ??= refresh(env).finally(() => (refreshing = undefined)));
}
const stale = (auth: Auth) => !!auth.expires_at && auth.expires_at - Date.now() < 5 * 60_000;
let refreshing: Promise<string> | undefined;
async function refresh(env: Env): Promise<string> {
  await env.store.reload?.(AUTH_KEY);
  const auth = read<Auth>(env, AUTH_KEY);
  if (auth && !stale(auth)) return auth.access_token;
  const t = auth?.refresh_token ? await relay(env, "/auth/refresh", { refresh_token: auth.refresh_token }) : {};
  if (t.access_token) {
    saveTokens(env, t);
    await env.store.sealed?.(); // before another tab gets the lock and reads it
    return t.access_token;
  }
  if (/^HTTP 5/.test(t.error ?? "")) throw new Error("Couldn't refresh the GitHub sign-in just now. It'll be tried again.");
  signOut(env);
  throw new Error("Your GitHub sign-in expired. Sign in again in Settings.");
}

/** A GitHub REST call. `accept` and `text` are for diffs (the shell's `gh pr diff`). */
export async function gh(env: Env, path: string, method = "GET", body?: unknown, opts: { accept?: string; text?: boolean } = {}) {
  const res = await (env.fetch ?? fetch)(REST + path, {
    method,
    cache: "no-store",
    headers: { Authorization: `Bearer ${await token(env)}`, Accept: opts.accept ?? "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (opts.text && res.ok) return res.text();
  const data = await res.json().catch(() => null);
  if (!res.ok) throw Object.assign(new Error(data?.message ?? `GitHub API error ${res.status}`), { status: res.status });
  return data;
}

export const login = async (env: Env): Promise<string> => (await gh(env, "/user")).login;

/** For isomorphic-git: the token as a password. Throws "Sign in to GitHub in Settings first." when signed out. */
export const gitAuth = async (env: Env) => ({ username: "x-access-token", password: await token(env) });

/** Who the shell's commits are by: the GitHub account, with its private noreply address; signed out, just "Beep". */
export async function commitAuthor(env: Env): Promise<{ name: string; email: string }> {
  if (!signedIn(env)) return { name: "Beep", email: "beep@users.noreply.github.com" };
  const u = await gh(env, "/user");
  return { name: u.name || u.login, email: `${u.id}+${u.login}@users.noreply.github.com` };
}

interface GhRepo {
  name: string;
  full_name: string;
  private: boolean;
  owner: { login: string };
}

/** Whether the GitHub app is installed anywhere this person can see. */
export const installed = async (env: Env) => ((await gh(env, "/user/installations?per_page=100")).installations ?? []).length > 0;

/** Every repo the GitHub app can reach for this person. */
export async function accessibleRepos(env: Env): Promise<GhRepo[]> {
  const out: GhRepo[] = [];
  for (const inst of (await gh(env, "/user/installations?per_page=100")).installations ?? [])
    for (let page = 1; page <= 10; page++) {
      const d = await gh(env, `/user/installations/${inst.id}/repositories?per_page=100&page=${page}`);
      out.push(...(d.repositories ?? []));
      if ((d.repositories ?? []).length < 100) break;
    }
  return out;
}

/** Like Squiggle's findExistingStorage: a private repo that already has Beep's marker, else one named like beep-chats. */
export async function findRepo(env: Env): Promise<string | null> {
  const repos = (await accessibleRepos(env)).filter((r) => r.private);
  const named = (r: GhRepo) => (r.name.toLowerCase() === REPO_NAME ? 2 : /beep|long-?con/i.test(r.name) ? 1 : 0);
  repos.sort((a, b) => named(b) - named(a));
  for (const r of repos.slice(0, 25))
    for (const marker of [MARKER, OLD_MARKER])
      try {
        await gh(env, `/repos/${r.full_name}/contents/${marker}`);
        return r.full_name;
      } catch {
        // Not this one.
      }
  return repos.find(named)?.full_name ?? null;
}

/** Makes a new private repo. Throws with code "cannot-create" when the app isn't allowed to (then the page links to github.com/new). */
export async function createRepo(env: Env, name = REPO_NAME): Promise<string> {
  try {
    return (await gh(env, "/user/repos", "POST", { name, private: true, auto_init: true, description: "Beep chats: transcripts and packets. Private." })).full_name;
  } catch (e) {
    const status = (e as { status?: number }).status;
    if (status === 401 || status === 403 || status === 404) throw Object.assign(new Error("GitHub didn't let Beep create the repo."), { code: "cannot-create" });
    if (status === 422) throw new Error(`You already have a repo named ${name}. Give the GitHub app access to it and it'll be found.`);
    throw e;
  }
}

/** Checks a repo before using it, like Squiggle: it has to be private and writable. */
export async function useRepo(env: Env, spec: string): Promise<Repo> {
  const m = spec.trim().replace(/^https:\/\/github\.com\//, "").replace(/\.git$|\/$/g, "").match(/^([\w.-]+)\/([\w.-]+)$/);
  if (!m) throw new Error("Enter the repo as owner/name.");
  let r;
  try {
    r = await gh(env, `/repos/${m[1]}/${m[2]}`);
  } catch (e) {
    if ((e as { status?: number }).status === 404) throw new Error(`Can't see ${m[1]}/${m[2]}. Install the GitHub app on it first.`);
    throw e;
  }
  if (!r.private) throw new Error("That repo is public, so your chats would be visible to everyone. Make it private or pick another.");
  if (r.permissions && !r.permissions.push) throw new Error("Beep can read that repo but not write to it. Give the GitHub app access to it.");
  const repo = { owner: r.owner.login, name: r.name, branch: r.default_branch || "main" };
  write(env, REPO_KEY, repo);
  env.store.removeItem(SYNCED_KEY); // A new repo gets everything.
  env.store.removeItem(OLD_SYNCED_KEY);
  env.store.removeItem(PULLED_KEY);
  env.store.removeItem(WHOLE_FILES_KEY);
  return repo;
}

export function forgetRepo(env: Env) {
  env.store.removeItem(REPO_KEY);
  env.store.removeItem(SYNCED_KEY);
  env.store.removeItem(OLD_SYNCED_KEY);
  env.store.removeItem(PULLED_KEY);
  env.store.removeItem(WHOLE_FILES_KEY);
}

/** "2026/11/27 (Fri)" → "2026-11-27". */
const slug = (day: string) => day.match(/^(\d{4})\/(\d{2})\/(\d{2})/)?.slice(1).join("-") ?? day.replace(/[^\w-]+/g, "-");
/** A turn file's folder: a migrated turn's old day, else the UTC date in its ID, so every browser files it in the same place. */
export const turnPath = (t: LogTurn) => {
  const old = t.legacy?.slice(0, t.legacy.lastIndexOf("#"));
  const date = old && isDayId(old) ? slug(old) : `${t.id.slice(0, 4)}-${t.id.slice(4, 6)}-${t.id.slice(6, 8)}`;
  return `turns/${date}/${t.id}.json`;
};
/** Where an old day's exchange n (from 1) was saved, before the turn log. */
const legacyPath = (day: string, n: number) => `turns/${slug(day)}/${String(n).padStart(3, "0")}.json`;

/**
 * The IDs of messages whose exchange is in the repo. The first time, the old per-day counts become IDs. They're kept
 * under a new key after that, so an old build still open in another tab can't write over them.
 */
export function syncedIds(env: Env, log: readonly LogTurn[]): Set<string> {
  const saved = read<unknown>(env, SYNCED_KEY);
  if (Array.isArray(saved)) return new Set(saved as string[]);
  const old = read<unknown>(env, OLD_SYNCED_KEY);
  const counts = (old && typeof old === "object" && !Array.isArray(old) ? old : {}) as Record<string, number>;
  const ids = new Set<string>();
  for (const t of log) {
    if (t.role !== "user" || !t.legacy) continue;
    const at = t.legacy.lastIndexOf("#");
    if (Number(t.legacy.slice(at + 1)) < (counts[t.legacy.slice(0, at)] ?? 0)) ids.add(t.id);
  }
  write(env, SYNCED_KEY, [...ids]);
  return ids;
}

/** The messages whose exchange the next sync will write, so the caller can load their full tool records. */
export const unsyncedTurns = (env: Env, log: readonly LogTurn[]): LogTurn[] => {
  const synced = syncedIds(env, log);
  return log.filter((t) => t.role === "user" && !synced.has(t.id));
};

/** One call as a line for the day file: the whole command for bash, the label otherwise. */
const callLine = (x: Step) => (x.tool === "bash" && typeof x.input?.command === "string" ? `$ ${x.input.command}` : x.label) + (x.isError ? "  [error]" : "");


/**
 * The files for what isn't in the repo yet: whole days as markdown, each new exchange as JSON. `full` holds the
 * messages' whole tool records, keyed by ID (this browser keeps trimmed copies); the JSON gets those, the day file the trimmed ones.
 */
export function changedFiles(log: readonly LogTurn[], packets: Packets, synced: Set<string>, full: Record<string, Step[]> = {}): Record<string, string> {
  const files: Record<string, string> = {};
  const pending = log.filter((t) => t.role === "user" && !synced.has(t.id));
  const days = new Set(pending.map(dayOf));
  const replies = new Map(log.flatMap((r) => (r.re ? [[r.re, r] as const] : [])));
  for (const { day, turns } of byDay(log)) if (days.has(day)) files[`days/${slug(day)}.md`] = dayMarkdown(day, turns, packets);
  for (const t of pending) {
    const reply = replies.get(t.id);
    const p = packets[t.id];
    const record = {
      turns: reply ? [t, reply] : [t],
      model: p?.model, packet: p?.text, packetTokens: p?.tokens, rawTurns: p?.raw,
      ...(p?.prefetch?.length ? { prefetch: full[`${t.id}:prefetch`] ?? p.prefetch } : {}),
      steps: full[t.id] ?? p?.steps ?? [],
      ...(p?.calls ? { calls: p.calls, context: p.context } : {}),
      ...(p?.log?.length ? { log: p.log } : {}),
      ...(p?.task ? { task: p.task } : {}),
    };
    files[turnPath(t)] = JSON.stringify(record, null, 2) + "\n";
  }
  return files;
}

function dayMarkdown(day: string, turns: LogTurn[], packets: Packets): string {
  const fence = (text: string) => {
    const ticks = "`".repeat(Math.max(3, ...[...text.matchAll(/`+/g)].map((m) => m[0].length + 1)));
    return `${ticks}text\n${text}\n${ticks}`;
  };
  const calls = (steps: Step[]) => {
    const text = steps.map((x) => (x.output === undefined ? callLine(x) : `${callLine(x)}\n${x.output}`)).join("\n\n");
    out.push(`<details><summary>${steps.length} tool ${steps.length === 1 ? "call" : "calls"}</summary>`, "", fence(text), "", "</details>", "");
  };
  const out = [`# ${day}`, ""];
  for (const t of turns) {
    const p = packets[t.role === "user" ? t.id : (t.re ?? "")];
    // Like the chat: what Beep said between tool calls, each with the calls after it, then the reply.
    const said = t.role === "assistant" && p?.steps?.some((x) => x.text) ? rounds(p.steps) : undefined;
    for (const r of said ?? []) {
      if (r.text) out.push("**Beep**", "", r.text, "");
      calls(r.steps);
    }
    out.push(`**${t.role === "user" ? (t.voice ? "You (voice)" : "You") : "Beep"}**`, "", said ? replyText(t.content, p!.steps!) : t.content, "");
    if (p && t.role === "user") {
      // The packet block, then each call made for the model before it saw the message, like the answer's tool calls.
      const calls = (p.prefetch ?? []).map((x) => `${x.tool} ${JSON.stringify(x.input ?? {})}\n${x.output ?? ""}`).join("\n\n");
      out.push(`<details><summary>${packetLabel(p)}${p.model ? ` · ${p.model}` : ""}</summary>`, "", fence(p.text), ...(calls ? ["", fence(calls)] : []), "", "</details>", "");
    }
    if (p?.steps?.length && t.role === "assistant" && !said) calls(p.steps);
  }
  return out.join("\n");
}

const README = `# Beep chats

Saved by the Beep web chat. \`days/\` has each day as you'd read it, with the packet behind each message and the tools behind each answer. \`turns/\` has every exchange as JSON, named by its message's ID, with the exact packet the model was given.
`;

/** Where a message's attached file goes in the repo: under its day, named by its ID. */
export const attachmentPath = (turn: LogTurn, name: string) => `attachments/${slug(dayOf(turn))}/${turn.id}-${name.replace(/[^\w.-]+/g, "-")}`;

/** Commits whatever isn't in the repo yet. Returns how many files went up (0 when there was nothing new).
 * `binaries` are extra files as base64, like attachments (path → data); they go up with the next commit. */
export async function sync(env: Env, log: readonly LogTurn[], packets: Packets, now = new Date(), binaries: Record<string, string> = {}, full: Record<string, Step[]> = {}): Promise<number> {
  const repo = savedRepo(env);
  if (!repo) return 0;
  const synced = syncedIds(env, log);
  const files = changedFiles(log, packets, synced, full);
  if (!Object.keys(files).length && !Object.keys(binaries).length) return 0;
  const sent = log.filter((t) => t.role === "user" && !synced.has(t.id)).map((t) => t.id);
  const base = `/repos/${repo.owner}/${repo.name}`;
  for (let attempt = 0; ; attempt++) {
    let parent: string;
    try {
      parent = (await gh(env, `${base}/git/ref/heads/${repo.branch}`)).object.sha;
    } catch (e) {
      // An empty repo has no branch yet, and the tree API can't start one, so the marker file's commit does.
      if (![404, 409].includes((e as { status?: number }).status ?? 0) || attempt) throw e;
      await gh(env, `${base}/contents/${MARKER}`, "PUT", { message: "Start Beep chats", content: b64(JSON.stringify({ app: "beep", v: 1, created: now.toISOString() }, null, 2) + "\n"), branch: repo.branch });
      files["README.md"] = README;
      continue;
    }
    const { tree: baseTree } = await gh(env, `${base}/git/commits/${parent}`);
    const blobs = await Promise.all(Object.entries(binaries).map(async ([path, content]) => ({ path, mode: "100644", type: "blob", sha: (await gh(env, `${base}/git/blobs`, "POST", { content, encoding: "base64" })).sha })));
    const tree = await gh(env, `${base}/git/trees`, "POST", { base_tree: baseTree.sha, tree: [...Object.entries(files).map(([path, content]) => ({ path, mode: "100644", type: "blob", content })), ...blobs] });
    const days = Object.keys(files).filter((p) => p.startsWith("days/")).length;
    const message = days ? `Chat: ${days} ${days === 1 ? "day" : "days"} updated` : `Update ${Object.keys(binaries).sort().join(", ")}`;
    const commit = await gh(env, `${base}/git/commits`, "POST", { message, tree: tree.sha, parents: [parent] });
    try {
      await gh(env, `${base}/git/refs/heads/${repo.branch}`, "PATCH", { sha: commit.sha });
    } catch (e) {
      // Someone else pushed in between: build on their commit instead (turn files are only ever written once, by one browser).
      if ((e as { status?: number }).status === 422 && attempt < 3) continue;
      throw e;
    }
    // Only when nothing else was pushed since the last pull; else the next pull still has to fetch it.
    if (read<string>(env, PULLED_KEY) === parent) write(env, PULLED_KEY, commit.sha);
    break;
  }
  write(env, SYNCED_KEY, [...synced, ...sent]);
  return Object.keys(files).length + Object.keys(binaries).length;
}

/** Turn IDs (and, from before the log, day ids) deleted in this browser: a pull leaves them out instead of bringing them back. */
export const SKIP_KEY = "beep:github-skip";
/** The repo commit this browser last pulled, so an unchanged repo costs one request. */
const PULLED_KEY = "beep:github-pulled";
/** Path → blob sha of each whole file (like settings.json) last read, so an unchanged one isn't fetched again. */
const WHOLE_FILES_KEY = "beep:github-files";
export const skipped = (env: Pick<Env, "store">) => new Set(read<string[]>(env as Env, SKIP_KEY) ?? []);
export const skipTurns = (env: Env, keys: string[]) => write(env, SKIP_KEY, [...new Set([...skipped(env), ...keys])]);
/** Turns an import brought back aren't deleted any more, nor are their old days. */
export const unskipTurns = (env: Env, keys: string[]) => {
  const back = new Set(keys);
  write(env, SKIP_KEY, [...skipped(env)].filter((k) => !back.has(k)));
};

/** What an exchange's file holds besides its turns. */
interface Saved { model?: string; packet?: string; packetTokens?: number; rawTurns?: number; prefetch?: Step[]; steps?: Step[]; calls?: CostCall[]; context?: number; log?: CallGist[]; task?: Task }
/** A turn file from before the log: one day's exchange n, by position. */
interface OldSaved extends Saved { day: string; turn: number; message: string; topics?: unknown[]; answer?: string }

const isTurn = (t: unknown): t is LogTurn => {
  const x = t as LogTurn;
  return !!x && isTurnId(x.id) && typeof x.at === "string" && (x.role === "user" || x.role === "assistant") && typeof x.content === "string";
};

/**
 * Brings in turns saved from another browser (the phone, say), merging them into `log` and `packets` in place by ID: a
 * turn this browser already has is skipped, every other one is added. Returns how many turns came in. Call it before
 * `sync`. `keepFull` gets each pulled exchange's whole tool record; the packets keep trimmed copies. `files` gets other
 * JSON files the caller keeps in the repo (path → what to do with the parsed file, null if it doesn't parse), like the
 * note marks and settings.json, each read only when it changed since this browser last read it.
 */
export async function pull(env: Env, log: LogTurn[], packets: Packets, canMerge = () => true, keepFull?: (key: string, steps: Step[]) => void, files: Record<string, (json: unknown) => void> = {}): Promise<number> {
  const repo = savedRepo(env);
  if (!repo) return 0;
  const base = `/repos/${repo.owner}/${repo.name}`;
  let head: string;
  try {
    head = (await gh(env, `${base}/git/ref/heads/${repo.branch}`)).object.sha;
  } catch (e) {
    if ([404, 409].includes((e as { status?: number }).status ?? 0)) return 0; // Empty repo: nothing to pull.
    throw e;
  }
  if (read<string>(env, PULLED_KEY) === head) return 0;
  const { tree } = await gh(env, `${base}/git/trees/${head}?recursive=1`);
  const blobText = async (sha: string) => new TextDecoder().decode(Uint8Array.from(atob((await gh(env, `${base}/git/blobs/${sha}`)).content.replace(/\s/g, "")), (c) => c.charCodeAt(0)));
  const blobJson = async (sha: string) => JSON.parse(await blobText(sha));
  const seen = read<Record<string, string>>(env, WHOLE_FILES_KEY) ?? {};
  for (const f of tree as { path: string; sha: string; type: string }[]) {
    if (f.type !== "blob" || !Object.hasOwn(files, f.path) || seen[f.path] === f.sha) continue;
    // A failed request stops the pull (and the save after it, which would write over the file); only broken JSON is null.
    const text = await blobText(f.sha);
    let json: unknown = null;
    try {
      json = JSON.parse(text);
    } catch {}
    files[f.path]!(json);
    seen[f.path] = f.sha;
    write(env, WHOLE_FILES_KEY, seen);
  }
  const skip = skipped(env);
  // A deleted day's old-format folder is never fetched.
  const skipFolders = new Set([...skip].filter(isDayId).map((d) => `turns/${slug(d)}/`));
  const synced = syncedIds(env, log);
  const have = new Set(log.map((t) => t.id));
  // Old-format files this browser saved or pulled before: their path is known from the message's old key.
  // shortcut: misses another browser rewriting an old file this one already has, which only happened when both saved offline from each other.
  const oldHave = new Set(log.flatMap((t) => (t.legacy && synced.has(t.id) ? [legacyPath(t.legacy.slice(0, t.legacy.lastIndexOf("#")), Number(t.legacy.slice(t.legacy.lastIndexOf("#") + 1)) / 2 + 1)] : [])));
  const wanted = (tree as { path: string; sha: string; type: string }[]).filter((f) => {
    const m = f.type === "blob" && f.path.match(/^(turns\/[^/]+\/)([^/]+)\.json$/);
    if (!m) return false;
    return isTurnId(m[2]!) ? !have.has(m[2]!) && !skip.has(m[2]!) : /^\d+$/.test(m[2]!) && !oldHave.has(f.path) && !skipFolders.has(m[1]!);
  });
  const fetched: unknown[] = [];
  // shortcut: one request per turn file, 20 at a time; a first pull of a long chat is hundreds of requests (GitHub allows 5,000 an hour).
  for (let i = 0; i < wanted.length; i += 20)
    fetched.push(...(await Promise.all(wanted.slice(i, i + 20).map((f) => blobJson(f.sha)))));
  // A turn started while this was fetching: merge next time, so nothing moves under it.
  if (!canMerge()) return 0;
  const exchanges: { turns: LogTurn[]; saved: Saved }[] = [];
  for (const file of fetched) {
    let turns: LogTurn[];
    const saved = file as Saved & Partial<OldSaved> & { turns?: unknown[] };
    if (Array.isArray(saved.turns)) {
      if (!saved.turns.every(isTurn) || saved.turns[0]?.role !== "user") continue;
      turns = saved.turns as LogTurn[];
    } else {
      // Mapped by the migration's rule, so it lands on the ID the browser that wrote it gave it. Undated days are refused.
      if (!isDayId(saved.day) || typeof saved.message !== "string" || skip.has(saved.day!)) continue;
      const i = (Number(saved.turn) - 1) * 2;
      const topics = Array.isArray(saved.topics) ? saved.topics.filter((x): x is string => typeof x === "string") : undefined;
      const message = legacyTurn(saved.day!, i, "user", saved.message, saved.day, topics);
      turns = saved.answer === undefined ? [message] : [message, { ...legacyTurn(saved.day!, i + 1, "assistant", saved.answer), re: message.id }];
    }
    synced.add(turns[0]!.id); // The repo has it, so a sync never sends it again.
    if (!skip.has(turns[0]!.id)) exchanges.push({ turns, saved });
  }
  const { added, twins } = mergeTurns(log, exchanges.flatMap((f) => f.turns));
  // An old exchange this browser already has at another position: the repo has that one too.
  for (const twin of twins.values()) synced.add(twin);
  const fresh = new Set(added.map((t) => t.id));
  for (const { turns, saved } of exchanges) {
    const id = turns[0]!.id;
    if (!fresh.has(id)) continue;
    if (saved.steps?.length) keepFull?.(id, saved.steps);
    if (saved.prefetch?.length) keepFull?.(`${id}:prefetch`, saved.prefetch);
    if (saved.packet !== undefined)
      packets[id] ??= { text: saved.packet, tokens: saved.packetTokens ?? 0, model: saved.model, raw: saved.rawTurns, ...(saved.prefetch?.length ? { prefetch: trimSteps(saved.prefetch) } : {}), ...(saved.steps?.length ? { steps: trimSteps(saved.steps) } : {}), ...(saved.calls ? { calls: saved.calls, context: saved.context } : {}), ...(saved.log?.length ? { log: saved.log } : {}), ...(saved.task ? { task: saved.task } : {}) };
  }
  write(env, SYNCED_KEY, [...synced]);
  write(env, PULLED_KEY, head);
  return added.length;
}

const b64 = (text: string) => btoa(String.fromCharCode(...new TextEncoder().encode(text)));
