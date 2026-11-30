// git's network side for the shell's `git` (gitcli.js calls these as git_clone, git_pull and git_push), after
// Squiggle's tools/git.js and guard.js: clones live in /repos/<name>; pushes are never forced; agent/ branches push
// freely and any other branch asks the user first (a push that changes .github/workflows/ asks every time).
// Everything comes in `deps`, so the policy tests in Node.

export const REPOS = "/repos";
export const AGENT_PREFIX = "agent/";

import type { Pfs } from "./workspace.ts";

export interface Author { name: string; email: string }
/** One thing to ask the user about. `grant`: what "Always allow" remembers (one repo + branch, or one repo + action).
 *  `fresh`: ask every time, never remembered (pushes that change .github/workflows/).
 *  `branch`: set on pushes, so "Do whatever" can let anything but main/master/gh-pages through (workflow changes still ask). */
export interface Ask { label: string; detail: string; grant?: string; fresh?: boolean; branch?: string }

/** The grant for pushing one branch of one repo. */
export const pushGrant = (repo: string, branch: string) => `push ${repo.toLowerCase()} ${branch}`;

export interface GitDeps {
  git: typeof import("isomorphic-git");
  fs: { promises: Pfs };
  /** http, corsProxy and auth for every network call. */
  net(): { http: any; [k: string]: unknown };
  author(): Promise<Author>;
  /** Resolves true when the user allows it. Absent: whatever needs asking is refused. */
  approve?(ask: Ask): Promise<boolean>;
  /** The private repo Beep saves chats to: never reachable from the shell. */
  isStorage(owner: string, name: string): boolean;
}

export type Result = { model: Record<string, unknown> & { error?: string } };
const no = (error: string): Result => ({ model: { error } });

// ── Paths ──────────────────────────────────────────────────────────────────

export async function exists(fs: { promises: Pfs }, p: string) {
  return fs.promises.stat(p).then(() => true, () => false);
}

export async function mkdirp(fs: { promises: Pfs }, p: string) {
  let cur = "";
  for (const part of p.split("/").filter(Boolean)) {
    cur += "/" + part;
    try {
      await fs.promises.mkdir(cur);
    } catch (e) {
      if ((e as { code?: string }).code !== "EEXIST") throw e;
    }
  }
}

export async function rmrf(fs: { promises: Pfs }, p: string): Promise<void> {
  const st = await fs.promises.lstat(p).catch(() => null);
  if (!st) return;
  if (st.isDirectory()) {
    for (const n of await fs.promises.readdir(p)) await rmrf(fs, `${p}/${n}`);
    await fs.promises.rmdir(p);
  } else await fs.promises.unlink(p);
}

// ── Names (guard.js) ───────────────────────────────────────────────────────

/** "owner/name" or a github.com link → { owner, name }. */
export function parseRepo(s: string) {
  const m = String(s || "").trim().match(/^(?:(?:https?:\/\/)?(?:www\.)?github\.com\/)?([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/i);
  if (!m) throw new Error(`"${s}" is not a GitHub repo. Use owner/name.`);
  return { owner: m[1]!, name: m[2]! };
}

/** "fix login" → "agent/fix-login". */
export function agentBranchName(raw: string) {
  let n = String(raw || "").trim().replace(/^agent\//, "");
  n = n.toLowerCase().replace(/[^a-z0-9._/-]+/g, "-").replace(/\/+/g, "/").replace(/^[-./]+|[-./]+$/g, "");
  n = n.replace(/\.\.+/g, ".").replace(/\.lock(\/|$)/g, "-lock$1");
  if (!n) throw new Error("Branch name is empty.");
  return AGENT_PREFIX + n.slice(0, 80);
}

const validBranch = (b: string) => /^[A-Za-z0-9._/-]+$/.test(b) && !b.includes("..") && !b.startsWith("/") && !b.endsWith("/") && !b.endsWith(".lock") && !b.includes("//");

/** agent/ branches are the agent's own; any other branch asks. */
export const pushPolicy = (branch: string): "free" | "ask" => (branch.startsWith(AGENT_PREFIX) ? "free" : "ask");
export const touchesWorkflows = (paths: string[]) => paths.filter((p) => /^\.github\/workflows\//.test(p));

// ── Repo helpers ───────────────────────────────────────────────────────────

async function originOf(d: GitDeps, dir: string) {
  const o = (await d.git.listRemotes({ fs: d.fs, dir }).catch(() => [])).find((r) => r.remote === "origin");
  const m = o?.url.match(/github\.com\/([^/]+)\/([^/]+?)(\.git)?$/);
  return m ? { owner: m[1]!, name: m[2]! } : null;
}

async function repoDir(d: GitDeps, name: string) {
  const dir = `${REPOS}/${name}`;
  if (!(await exists(d.fs, `${dir}/.git`))) throw new Error(`/repos/${name} is not a git repo. git clone owner/name first.`);
  return dir;
}

/** Commits on the branch GitHub doesn't have yet, newest first. */
async function commitsAhead(d: GitDeps, dir: string, branch: string) {
  const { git, fs } = d;
  const remote = await git.resolveRef({ fs, dir, ref: `refs/remotes/origin/${branch}` }).catch(() => null);
  const known = new Set(remote ? [remote] : []);
  if (!remote)
    for (const b of await git.listBranches({ fs, dir, remote: "origin" }).catch(() => []))
      for (const c of await git.log({ fs, dir, ref: `refs/remotes/origin/${b}`, depth: 200 }).catch(() => [])) known.add(c.oid);
  const out: { oid: string; parent: string | null; message: string }[] = [];
  for (const c of await git.log({ fs, dir, ref: branch, depth: 30 }).catch(() => [])) {
    if (known.has(c.oid)) break;
    out.push({ oid: c.oid, parent: c.commit.parent[0] ?? null, message: c.commit.message.split("\n")[0]!.slice(0, 120) });
  }
  return out;
}

/** Files those commits change, each against its first parent. */
async function changedPaths(d: GitDeps, dir: string, commits: { oid: string; parent: string | null }[]) {
  const { git, fs } = d;
  const paths = new Set<string>();
  for (const c of commits) {
    const trees = c.parent ? [git.TREE({ ref: c.parent }), git.TREE({ ref: c.oid })] : [git.TREE({ ref: c.oid })];
    await git.walk({
      fs, dir, trees,
      map: async (filepath, [a, b]) => {
        if (filepath === ".") return;
        if (!c.parent) return void ((await a?.type()) === "blob" && paths.add(filepath));
        if ((await a?.type()) === "tree" || (await b?.type()) === "tree") return;
        if ((await a?.oid()) !== (await b?.oid())) paths.add(filepath);
      },
    });
  }
  return [...paths];
}

// ── clone, pull, push ──────────────────────────────────────────────────────

export async function clone(d: GitDeps, spec: string, branch?: string): Promise<Result> {
  let r;
  try {
    r = parseRepo(spec);
  } catch (e) {
    return no((e as Error).message);
  }
  if (d.isStorage(r.owner, r.name)) return no("That's your Beep chats repo; the shell can't reach it.");
  const { git, fs } = d;
  const dir = `${REPOS}/${r.name}`;
  if (await exists(fs, `${dir}/.git`)) {
    const o = await originOf(d, dir);
    if (o && (o.owner.toLowerCase() !== r.owner.toLowerCase() || o.name.toLowerCase() !== r.name.toLowerCase())) return no(`/repos/${r.name} already holds ${o.owner}/${o.name}.`);
    await git.pull({ fs, dir, ...d.net(), singleBranch: true, fastForwardOnly: true, author: await d.author() }).catch(() => {});
    return { model: { ok: true, already_cloned: true, path: `/repos/${r.name}` } };
  }
  await mkdirp(fs, dir);
  try {
    await git.clone({ fs, dir, url: `https://github.com/${r.owner}/${r.name}.git`, ref: branch || undefined, singleBranch: false, depth: 50, ...d.net() });
  } catch (e) {
    await rmrf(fs, dir);
    return no(netError(e, `${r.owner}/${r.name}`, "clone"));
  }
  return { model: { ok: true, path: `/repos/${r.name}` } };
}

export async function pull(d: GitDeps, name: string): Promise<Result> {
  const { git, fs } = d;
  let dir;
  try {
    dir = await repoDir(d, name);
  } catch (e) {
    return no((e as Error).message);
  }
  const branch = await git.currentBranch({ fs, dir, fullname: false });
  if (!branch) return no("Not on a branch (detached HEAD).");
  try {
    await git.fetch({ fs, dir, remote: "origin", ...d.net() });
  } catch (e) {
    return no(netError(e, name, "fetch"));
  }
  const remote = await git.resolveRef({ fs, dir, ref: `refs/remotes/origin/${branch}` }).catch(() => null);
  if (!remote) return { model: { ok: true, note: `Branch ${branch} is not on GitHub yet.` } };
  try {
    await git.merge({ fs, dir, ours: branch, theirs: `origin/${branch}`, fastForwardOnly: true, author: await d.author() });
  } catch (e) {
    return no(`Could not fast-forward (your branch and GitHub's have diverged): ${(e as Error).message}. Use git fetch, then git merge origin/${branch}.`);
  }
  await git.checkout({ fs, dir, ref: branch });
  return { model: { ok: true, branch } };
}

export async function push(d: GitDeps, name: string, named?: string): Promise<Result> {
  const { git, fs } = d;
  let dir;
  try {
    dir = await repoDir(d, name);
  } catch (e) {
    return no((e as Error).message);
  }
  const branch = named || (await git.currentBranch({ fs, dir, fullname: false }));
  if (!branch) return no("Not on a branch (detached HEAD). Start one: git switch -c <name>.");
  if (!validBranch(branch)) return no(`"${branch}" is not a valid branch name.`);
  if (named && !(await git.listBranches({ fs, dir })).includes(named)) return no(`There's no local branch ${named} to push.`);
  const o = await originOf(d, dir);
  if (!o) return no("This repo has no GitHub origin to push to.");
  if (d.isStorage(o.owner, o.name)) return no("That's your Beep chats repo; the shell can't reach it.");
  const where = `${o.owner}/${o.name}`;

  // The answer comes from the user (approve), never from anything the model says.
  const commits = await commitsAhead(d, dir, branch);
  const workflows = touchesWorkflows(await changedPaths(d, dir, commits));
  if (workflows.length || pushPolicy(branch) === "ask") {
    if (!d.approve) return no(`Pushing to ${branch} needs the user's OK, and no one is here to give it. Push an ${AGENT_PREFIX} branch instead.`);
    const detail = [...commits.map((c) => `${c.oid.slice(0, 7)} ${c.message}`), ...(workflows.length ? ["", `Changes GitHub Actions workflows: ${workflows.join(", ")}`] : [])].join("\n");
    if (!(await d.approve({ label: `Push ${commits.length} ${commits.length === 1 ? "commit" : "commits"} to ${branch} in ${where}?`, detail, branch, ...(workflows.length ? { fresh: true } : { grant: pushGrant(where, branch) }) })))
      return no(`The user didn't allow pushing to ${branch} in ${where}. Don't try again; ask them how they'd like to go on (for example, push an ${AGENT_PREFIX} branch and open a pull request).`);
  }
  let r;
  try {
    r = await git.push({ fs, dir, remote: "origin", ref: branch, remoteRef: branch, force: false, ...d.net() });
  } catch (e) {
    if (/fast-forward|PushRejected/i.test(String((e as Error)?.message ?? e) + (e as { code?: string })?.code)) return no(`GitHub rejected the push: ${branch} has new commits on GitHub. git pull first. (Beep never force-pushes.)`);
    return no(netError(e, where, "push"));
  }
  if (r && r.ok === false) return no(`Push rejected: ${JSON.stringify(r.refs ?? {})}${/workflow/i.test(JSON.stringify(r.refs ?? {})) ? " (changing .github/workflows/ needs the Workflows permission on the GitHub app)" : ""}`);
  return { model: { ok: true, branch, compare_url: branch.startsWith(AGENT_PREFIX) ? `https://github.com/${where}/compare/${encodeURIComponent(branch)}` : null } };
}

function netError(e: unknown, repo: string, what: string) {
  const msg = String((e as Error)?.message ?? e);
  if (/sign in/i.test(msg)) return `${msg} (${repo} needs it to ${what}.)`;
  if (/40[134]|HttpError|cancel/i.test(msg + (e as { code?: string })?.code))
    return `GitHub refused to ${what} ${repo}: it doesn't exist, or it's private and the GitHub app can't reach it (sign in and install it in Settings), or you can't write to it. Tell the user; don't retry.`;
  return `${what} failed: ${msg}`;
}
