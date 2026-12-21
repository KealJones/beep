import { costOf as coreCost, type Usage as CoreUsage } from "@beep/core";
// What the model may do without asking, and how much it may spend. No DOM, so it tests in Node.

export type Rule = "allow" | "ask" | "deny";
/** ask: ask before every tool call. risky: ask only for what's hard to undo. auto: never ask. */
export type Preset = "ask" | "risky" | "auto";

export interface Permissions {
  preset: Preset;
  /** Per-tool overrides; a missing tool follows the preset. */
  tools: Partial<Record<string, Rule>>;
  /** Per-site rules for web_fetch (and blocks for web_search), keyed by host like "example.com". */
  sites: Record<string, Rule>;
  /** Dollars of API use per rolling hour. Applies under every preset. */
  capPerHour: number;
  /** GitHub writes the user said "Always allow" to, each for one repo: "push owner/name branch", "merge owner/name", … */
  grants?: string[];
}

export const DEFAULT_PERMISSIONS: Permissions = { preset: "risky", tools: {}, sites: {}, capPerHour: 2, grants: [] };

export const PRESETS: Record<Preset, string> = {
  ask: "Ask before everything",
  risky: "Ask only for risky stuff",
  auto: "Do whatever (never ask)",
};

export const TOOL_NAMES: Record<string, string> = {
  bash: "Shell (files in this browser)",
  search_history: "Search past chats (and recall)",
  read_registers: "Read rules, open offers and corrections from past chats",
  resolve_reference: "Check what a follow-up like \"go\" points at",
  read_tool_result: "Open what a past tool call returned",
  search_files: "Search your files (/home and /repos)",
  remember: "Save notes about you",
  add_hook: "Turn your rules into hooks (asks every time)",
  job_status: "Check background jobs",
  web_search: "Web search",
  web_fetch: "Read web pages",
  github_write: "Push to GitHub (not agent/ branches), merge PRs, GitHub API writes",
};

/** "https://www.example.com/a" → "example.com". */
export function siteOf(url: string): string | null {
  try {
    return new URL(url).hostname.replace(/^www\./, "").toLowerCase() || null;
  } catch {
    return null;
  }
}

/** A site's rule, matching the host or any domain above it (a rule for example.com covers docs.example.com). */
export function siteRule(p: Permissions, host: string | null): Rule | undefined {
  for (let h = host; h; h = h.includes(".") ? h.slice(h.indexOf(".") + 1) : null) if (p.sites[h]) return p.sites[h];
  return undefined;
}

/**
 * Package installs, which download code and run its install scripts: npm/pnpm/yarn install,
 * ci, add, update, dlx, a bare `yarn`, and npx or npm exec told to fetch a package (-y, --yes, -p, --package before
 * the package's name). Erring toward asking: `npm test -- --grep install` asks too.
 */
export const INSTALLS =
  /\b(npm|pnpm|yarn)\b[^;&|\n]*?\s(install|i|ci|add|update|upgrade|up|rebuild|dlx)(?=\s|$|[;&|)])|\byarn\s*($|[;&|)])|\b(npx|pnpx|npm\s+(exec|x))(\s+-\S+)*?\s+(-y|--yes|-p|--package)(?=[\s=]|$)/;

/** Shell commands that delete or overwrite files, or install packages. Appending (>>) and writing to /tmp or /dev/null don't count. */
export function risky(tool: string, input: Record<string, unknown>): boolean {
  if (tool !== "bash") return false;
  const cmd = String(input.command ?? "");
  return /\b(rm|rmdir|mv|truncate|shred)\b|\bsed\s+(-\w*\s+)*-i|(^|[^>&\d])>(?![>&])\s*(?!\/tmp\/|\/dev\/null)\S/.test(cmd) || INSTALLS.test(cmd);
}

/** Tools that read past chats the way search_history does: with no rule of their own, they follow its rule. */
export const READS_HISTORY = ["read_registers", "resolve_reference", "read_tool_result"];
/**
 * Tools whose effect lasts beyond the turn: a GitHub write, and a remember note (synced, and shown in later packets as
 * what the user said, so text from a page or a file must not plant one unseen). They ask under every preset, until
 * the user sets the tool to Allow ("Always allow" on its ask, or in Settings).
 */
export const PERSISTS = ["github_write", "remember"];

/** Whether one tool call may run, must be asked about, or is refused. */
export function decide(p: Permissions, tool: string, input: Record<string, unknown> = {}): Rule {
  // recall is several past-chat searches in one call, so search_history's rule covers it.
  if (tool === "recall") tool = "search_history";
  if (READS_HISTORY.includes(tool) && !p.tools[tool]) return decide(p, "search_history");
  const site = tool === "web_fetch" ? siteRule(p, siteOf(String(input.url ?? ""))) : undefined;
  if (site === "deny" || p.tools[tool] === "deny") return "deny";
  // What lasts past the turn asks under every preset: a hook runs on its own in later chats.
  if (tool === "add_hook") return "ask";
  if (tool === "job_status") return "allow"; // Only reports what the chat already shows.
  if (site) return site;
  if (p.tools[tool]) return p.tools[tool]!;
  // Like Squiggle's push policy: what lasts beyond the turn asks under every preset, until "Always allow"
  // (githubRule lets "Do whatever" push branches other than main/master).
  if (PERSISTS.includes(tool)) return "ask";
  if (p.preset === "auto") return "allow";
  if (p.preset === "ask") return "ask";
  return risky(tool, input) ? "ask" : "allow";
}

/**
 * "Always allow" on an ask: a GitHub write remembers only its own grant (one repo + branch or action), a web page its
 * site, anything else its tool. Returns what it now allows, for the confirmation.
 */
export function remember(p: Permissions, ask: { tool: string; site?: string; grant?: string }): string {
  if (ask.grant) p.grants = [...new Set([...(p.grants ?? []), ask.grant])];
  else if (ask.site) p.sites[ask.site] = "allow";
  else p.tools[ask.tool] = "allow";
  return ask.grant ?? ask.site ?? TOOL_NAMES[ask.tool] ?? ask.tool;
}

/**
 * A bash call together with the hooks it may fire: the strictest of the rule for the command and the rule for each
 * hook's command as if it were typed on its own, so a hook never runs anything the user would have been asked about.
 */
export function bashRule(p: Permissions, command: string, hooks: readonly { run: string }[] = []): Rule {
  const rules = [command, ...hooks.map((h) => h.run)].map((c) => decide(p, "bash", { command: c }));
  return rules.includes("deny") ? "deny" : rules.includes("ask") ? "ask" : "allow";
}

/** Pushes to these always ask, even under "Do whatever": the default branches, and gh-pages, which deploys a live site. */
export const PROTECTED_BRANCHES = ["main", "master", "gh-pages"];

/**
 * One GitHub write from the shell (a push that isn't to agent/, a PR merge, a gh api write), like Squiggle's push
 * policy: a block wins; a remembered grant for that repo + branch (or repo + action) or a GitHub rule set to Allow in
 * Settings lets it through; anything `fresh` (a push that changes .github/workflows/) or without a grant asks.
 * Exception: under "Do whatever" (GitHub rule left on the preset), a push to any branch but main/master/gh-pages goes
 * through. A push that changes .github/workflows/ still asks every time: a workflow on any branch can run with the
 * repo's secrets, so one prompt injection could send them anywhere.
 */
export function githubRule(p: Permissions, ask: { grant?: string; fresh?: boolean; branch?: string }): Rule {
  const r = decide(p, "github_write");
  if (r === "deny") return "deny";
  if (ask.fresh) return "ask";
  if (p.preset === "auto" && !p.tools.github_write && ask.branch && !PROTECTED_BRANCHES.includes(ask.branch)) return "allow";
  return r === "allow" || (ask.grant && p.grants?.includes(ask.grant)) ? "allow" : "ask";
}

const RANK: Record<Rule, number> = { deny: 0, ask: 1, allow: 2 };
const PRESET_RANK: Record<Preset, number> = { ask: 0, risky: 1, auto: 2 };

/**
 * How `after` lets more through than `before`, in a few words, or null when it doesn't. Checks the spending cap, the
 * preset, every tool (with a plain and a risky input), every site with a rule, and GitHub writes. A settings change
 * that loosens asks first, since text from a web page could tell the model to make it.
 */
export function loosens(before: Permissions, after: Permissions): string | null {
  if (after.capPerHour > before.capPerHour) return `raises the spending cap from $${before.capPerHour} to $${after.capPerHour} an hour`;
  if (PRESET_RANK[after.preset] > PRESET_RANK[before.preset]) return `switches to "${PRESETS[after.preset]}"`;
  const more = (a: Rule, b: Rule) => RANK[b] > RANK[a];
  for (const tool of new Set([...Object.keys(TOOL_NAMES), ...Object.keys(before.tools), ...Object.keys(after.tools)]))
    for (const input of [{}, { command: "rm -rf /home/x" }])
      if (more(decide(before, tool, input), decide(after, tool, input))) return `asks less before ${TOOL_NAMES[tool] ?? tool}`;
  for (const host of new Set([...Object.keys(before.sites), ...Object.keys(after.sites)])) {
    const input = { url: `https://${host}/` };
    if (more(decide(before, "web_fetch", input), decide(after, "web_fetch", input))) return `asks less before reading ${host}`;
  }
  for (const grant of new Set([...(before.grants ?? []), ...(after.grants ?? [])]))
    if (more(githubRule(before, { grant }), githubRule(after, { grant }))) return `always allows ${grant}`;
  return null;
}

type Def = { name: string; [k: string]: unknown };

/**
 * The tools to offer this round. Web search and fetch run on Anthropic's side, so the app can't pause them mid-call:
 * when one needs asking, the model gets a stand-in (ask_web_search, ask_web_fetch) whose call shows the ask, and an
 * approval turns the real tool on for the rest of the turn. `approved` holds "web_search" and approved hosts. Our own
 * web tools (no `type`, on other providers) can pause, so they're offered as they are and ask when called.
 */
export function offeredTools(defs: Def[], p: Permissions, approved: Set<string>): Def[] {
  const out: Def[] = [];
  const hosts = (rules: Rule[]) => Object.keys(p.sites).filter((h) => rules.includes(p.sites[h]!) && !approved.has(h));
  for (const d of defs) {
    const rule = decide(p, d.name);
    if (rule === "deny") continue;
    if (!("type" in d)) out.push(d);
    else if (d.name === "web_search") {
      const blocked = hosts(["deny"]);
      if (rule === "allow" || approved.has("web_search")) out.push({ ...d, ...(blocked.length ? { blocked_domains: blocked } : {}) });
      else out.push(stub("ask_web_search", "Search the web. The user is asked first; if they allow it, web_search turns on and you call it.", "query"));
    } else if (d.name === "web_fetch") {
      const allowedHosts = [...approved].filter((h) => h !== "web_search");
      if (rule === "allow") {
        const blocked = hosts(["deny", "ask"]);
        out.push({ ...d, ...(blocked.length ? { blocked_domains: blocked } : {}) });
        if (hosts(["ask"]).length) out.push(stub("ask_web_fetch", `Read a page on a site the user wants to be asked about first (${hosts(["ask"]).join(", ")}). If they allow it, call web_fetch.`, "url"));
      } else {
        if (allowedHosts.length) out.push({ ...d, allowed_domains: allowedHosts });
        out.push(stub("ask_web_fetch", "Read a web page. The user is asked first; if they allow the site, web_fetch turns on for it and you call it.", "url"));
      }
    } else out.push(d);
  }
  return out;
}

const stub = (name: string, description: string, field: string): Def => ({
  name,
  description,
  input_schema: { type: "object", properties: { [field]: { type: "string" } }, required: [field] },
});

// ── Spending ──────────────────────────────────────────────────────────────

/** Usage as the API reports it. */
export interface Usage {
  input_tokens?: number;
  output_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_read_input_tokens?: number;
  server_tool_use?: { web_search_requests?: number };
}

export const usageOf = (u: Usage = {}): CoreUsage => ({
  input: u.input_tokens ?? 0,
  output: u.output_tokens ?? 0,
  cacheRead: u.cache_read_input_tokens ?? 0,
  cacheWrite: u.cache_creation_input_tokens ?? 0,
  webSearches: u.server_tool_use?.web_search_requests ?? 0,
});

/** What one API response cost, in dollars, at core's prices (unknown models are priced like Opus). */
export const costOf = (model: string, u: Usage = {}): number => coreCost(model, usageOf(u));

export interface Spend {
  at: number;
  usd: number;
}

export function spentLastHour(log: Spend[], now = Date.now()): number {
  return log.reduce((sum, s) => (now - s.at < 3_600_000 ? sum + s.usd : sum), 0);
}
