import assert from "node:assert/strict";
import { test } from "node:test";
import type { Session } from "@beep/core";
import { sendTurn, type Ask } from "../src/chat.ts";
import { bashRule, costOf, decide, DEFAULT_PERMISSIONS, githubRule, offeredTools, risky, siteOf, spentLastHour, type Permissions } from "../src/permissions.ts";
import { toolDefs } from "../src/tools.ts";

const perms = (over: Partial<Permissions> = {}): Permissions => ({ ...DEFAULT_PERMISSIONS, ...over });

test("risky means deleting or overwriting files, not reading or appending", () => {
  for (const c of ["rm /home/a.txt", "mv a b", "echo hi > /home/notes.txt", "sed -i s/a/b/ f", "cat x >f"]) assert.ok(risky("bash", { command: c }), c);
  for (const c of ["ls /home", "cat a | grep b", "echo hi >> /home/log.txt", "ls 2>&1", "echo x > /tmp/y", "cmd > /dev/null", "grep -rn form /home"]) assert.ok(!risky("bash", { command: c }), c);
  assert.ok(!risky("web_search", {}));
});

test("presets, then tool overrides, then sites, with a block anywhere winning", () => {
  assert.equal(decide(perms({ preset: "auto" }), "bash", { command: "rm -r /home" }), "allow");
  assert.equal(decide(perms({ preset: "ask" }), "search_history", { query: "x" }), "ask");
  assert.equal(decide(perms({ preset: "risky" }), "bash", { command: "rm a" }), "ask");
  assert.equal(decide(perms({ preset: "risky" }), "bash", { command: "ls" }), "allow");
  assert.equal(decide(perms({ preset: "ask", tools: { bash: "allow" } }), "bash", { command: "rm a" }), "allow");
  // GitHub writes (a push that isn't to agent/, a merge) ask under every preset until "Always allow".
  assert.equal(decide(perms({ preset: "auto" }), "github_write"), "ask");
  assert.equal(decide(perms({ preset: "auto", tools: { github_write: "allow" } }), "github_write"), "allow");
});

test("Always allow on a GitHub write covers that one repo + branch (or action); workflow pushes always ask", () => {
  const p = perms({ preset: "auto", grants: ["push k/demo main", "merge k/demo"] });
  assert.equal(githubRule(p, { grant: "push k/demo main" }), "allow");
  assert.equal(githubRule(p, { grant: "push k/demo release" }), "ask", "another branch");
  assert.equal(githubRule(p, { grant: "push k/other main" }), "ask", "another repo");
  assert.equal(githubRule(p, { grant: "merge k/demo and delete-branch" }), "ask", "another action");
  assert.equal(githubRule(p, { fresh: true }), "ask");
  assert.equal(githubRule(perms({ tools: { github_write: "deny" }, grants: ["push k/demo main"] }), { grant: "push k/demo main" }), "deny");
  assert.equal(decide(perms({ preset: "auto", tools: { web_fetch: "deny" }, sites: { "example.com": "allow" } }), "web_fetch", { url: "https://example.com" }), "deny");
  assert.equal(decide(perms({ preset: "auto", sites: { "example.com": "ask" } }), "web_fetch", { url: "https://docs.example.com/a" }), "ask");
  assert.equal(decide(perms({ preset: "ask", sites: { "example.com": "allow" } }), "web_fetch", { url: "https://www.example.com/" }), "allow");
  assert.equal(siteOf("not a url"), null);
});

test("Do whatever pushes any branch but main/master/gh-pages without asking; workflow changes still ask", () => {
  const auto = perms({ preset: "auto" });
  assert.equal(githubRule(auto, { branch: "feature/x", grant: "push k/demo feature/x" }), "allow");
  assert.equal(githubRule(auto, { branch: "feature/x", fresh: true }), "ask", "a workflow change can run with the repo's secrets");
  assert.equal(githubRule(auto, { branch: "gh-pages", grant: "push k/demo gh-pages" }), "ask", "gh-pages deploys a live site");
  assert.equal(githubRule(auto, { branch: "main", grant: "push k/demo main" }), "ask");
  assert.equal(githubRule(auto, { branch: "master", fresh: true }), "ask");
  assert.equal(githubRule(auto, { grant: "merge k/demo" }), "ask", "merges still ask");
  assert.equal(githubRule(perms({ preset: "risky" }), { branch: "feature/x" }), "ask", "only under Do whatever");
  assert.equal(githubRule(perms({ preset: "auto", tools: { github_write: "ask" } }), { branch: "feature/x" }), "ask", "an explicit GitHub rule wins");
  assert.equal(githubRule(perms({ preset: "auto", tools: { github_write: "deny" } }), { branch: "feature/x" }), "deny");
});

test("web tools that need asking become stand-ins, and an OK turns the real one on for that site", () => {
  const defs = toolDefs("claude-sonnet-5-5");
  const names = (p: Permissions, a = new Set<string>()) => offeredTools(defs, p, a).map((d) => d.name);
  assert.deepEqual(names(perms({ preset: "auto" })), ["bash", "search_history", "find_code", "add_hook", "web_search", "web_fetch"]);
  assert.deepEqual(names(perms({ preset: "ask" })), ["bash", "search_history", "find_code", "add_hook", "ask_web_search", "ask_web_fetch"]);
  assert.deepEqual(names(perms({ preset: "ask" }), new Set(["web_search", "a.com"])), ["bash", "search_history", "find_code", "add_hook", "web_search", "web_fetch", "ask_web_fetch"]);
  assert.deepEqual(offeredTools(defs, perms({ preset: "ask" }), new Set(["a.com"])).find((d) => d.name === "web_fetch")?.allowed_domains, ["a.com"]);
  const auto = offeredTools(defs, perms({ preset: "auto", tools: { bash: "deny" }, sites: { "bad.com": "deny", "careful.com": "ask" } }), new Set());
  assert.deepEqual(auto.map((d) => d.name), ["search_history", "find_code", "add_hook", "web_search", "web_fetch", "ask_web_fetch"]);
  assert.deepEqual(auto.find((d) => d.name === "web_fetch")?.blocked_domains, ["bad.com", "careful.com"]);
  assert.deepEqual(auto.find((d) => d.name === "web_search")?.blocked_domains, ["bad.com"]);
});

test("cost: tokens by model, plus web searches", () => {
  assert.equal(costOf("claude-sonnet-5-5", { input_tokens: 1_000_000, output_tokens: 100_000 }), 3);
  assert.equal(costOf("claude-opus-5-5", { input_tokens: 0, output_tokens: 0, server_tool_use: { web_search_requests: 3 } }), 0.03);
  assert.equal(spentLastHour([{ at: 0, usd: 5 }, { at: 3_000_000, usd: 1 }], 3_700_000), 1);
});

/** A fake API that asks for one tool call, then answers. */
function api(call: { name: string; input: Record<string, unknown> }) {
  const bodies: any[] = [];
  const fetch = (async (_u: string, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)));
    const first = bodies.length === 1;
    const content = first ? [{ type: "tool_use", id: "t1", ...call }] : [{ type: "text", text: "done" }];
    return new Response(JSON.stringify({ content, stop_reason: first ? "tool_use" : "end_turn", usage: { input_tokens: 1000, output_tokens: 100 } }), { status: 200 });
  }) as unknown as typeof globalThis.fetch;
  return { fetch, bodies };
}

const store = () => {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) };
};

test("an ask that's refused never runs the tool, and the model is told", async () => {
  const a = api({ name: "bash", input: { command: "rm /home/a.txt" } });
  const asks: Ask[] = [];
  const history: Session[] = [];
  await sendTurn(history, "clean up", { apiKey: "k", model: "claude-sonnet-5-5", fetch: a.fetch, store: store(), permissions: perms(), approve: async (x) => (asks.push(x), false) });
  assert.equal(asks.length, 1);
  assert.equal(asks[0]!.detail, "rm /home/a.txt");
  assert.deepEqual(a.bodies[1].messages.at(-1).content[0], { type: "tool_result", tool_use_id: "t1", content: "The user said no to this.", is_error: true });
});

test("approving a site turns web_fetch on for it in the next call", async () => {
  const a = api({ name: "ask_web_fetch", input: { url: "https://news.example.com/story" } });
  await sendTurn([], "read it", { apiKey: "k", model: "claude-sonnet-5-5", fetch: a.fetch, permissions: perms({ preset: "ask" }), approve: async (x) => x.site === "news.example.com" });
  assert.ok(!a.bodies[0].tools.some((t: { name: string }) => t.name === "web_fetch"));
  assert.deepEqual(a.bodies[1].tools.find((t: { name: string }) => t.name === "web_fetch").allowed_domains, ["news.example.com"]);
});

test("the spending cap stops a turn before the next call, under every preset", async () => {
  const a = api({ name: "search_history", input: { query: "x" } });
  const log = [{ at: Date.now(), usd: 0.998 }];
  // The tool already ran, so the turn is kept, saying the cap is where it stopped.
  const r = await sendTurn([], "hi", { apiKey: "k", model: "claude-opus-5-5", fetch: a.fetch, permissions: perms({ preset: "auto", capPerHour: 1 }), spend: { log, record: (s) => log.push(s) } });
  assert.match(r.answer, /Stopped before finishing: .*spending cap of \$1 an hour/);
  assert.equal(a.bodies.length, 1, "the first call went, the second was stopped");
});

test("a command's hooks get the strictest rule of the command and each hook's command", () => {
  const p = perms();
  assert.equal(bashRule(p, "git status", []), "allow");
  assert.equal(bashRule(p, "git status", [{ run: "ls /home" }]), "allow");
  assert.equal(bashRule(p, "git status", [{ run: "ls" }, { run: "rm -rf /home/build" }]), "ask");
  assert.equal(bashRule({ ...p, preset: "auto" }, "git status", [{ run: "rm -rf /home/build" }]), "allow");
  assert.equal(bashRule({ ...p, preset: "ask" }, "git status", []), "ask");
  assert.equal(bashRule({ ...p, tools: { bash: "deny" } }, "git status", [{ run: "ls" }]), "deny");
});

test("add_hook asks under every preset, even set to Allow; only a block stops it", () => {
  for (const preset of ["ask", "risky", "auto"] as const) assert.equal(decide(perms({ preset }), "add_hook"), "ask", preset);
  assert.equal(decide(perms({ preset: "auto", tools: { add_hook: "allow" } }), "add_hook"), "ask");
  assert.equal(decide(perms({ tools: { add_hook: "deny" } }), "add_hook"), "deny");
});
