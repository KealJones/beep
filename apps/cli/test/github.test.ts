import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { newTurn, type LogTurn } from "@beep/core";
import * as GH from "@beep/web/github";
import { chat } from "../src/chat.ts";
import { github } from "../src/github.ts";

const now = new Date(2026, 10, 30, 12);
const b64 = (s: string) => Buffer.from(s).toString("base64");
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

/** A private KealJones/chats repo on a fake GitHub: whole files by path, one commit per push. Plus the sign-in relay. */
function fakeRepo(files: Record<string, string> = {}) {
  let head = "c0";
  const trees = new Map<string, Record<string, string>>();
  const commits = new Map<string, Record<string, string>>([["c0", { ...files }]]);
  const pushed: Record<string, string>[] = [];
  const fetch = (async (url: string, init: RequestInit = {}) => {
    const method = init.method ?? "GET";
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    const p = url.replace(GH.RELAY, "relay:").replace("https://api.github.com", "").replace("/repos/KealJones/chats", "");
    if (p === "relay:/auth/device") return json({ device_code: "dc", user_code: "ABCD-1234", verification_uri: "https://github.com/login/device", interval: 5 });
    if (p === "relay:/auth/token") return json({ access_token: "tok", expires_in: 28800 });
    if (p === "/user") return json({ login: "KealJones" });
    if (p === "") return json({ private: true, owner: { login: "KealJones" }, name: "chats", default_branch: "main", permissions: { push: true } });
    if (p === "/git/ref/heads/main") return json({ object: { sha: head } });
    if (p.startsWith("/git/trees/") && method === "GET") return json({ tree: Object.keys(commits.get(head)!).map((f) => ({ path: f, sha: `blob:${f}`, type: "blob" })) });
    if (p.startsWith("/git/blobs/blob:")) return json({ content: b64(commits.get(head)![decodeURIComponent(p.slice("/git/blobs/blob:".length))]!) });
    if (p.startsWith("/git/commits/") && method === "GET") return json({ tree: { sha: `tree:${p.slice(13)}` } });
    if (p === "/git/trees") {
      const sha = `t${trees.size + 1}`;
      trees.set(sha, Object.fromEntries(body.tree.map((e: { path: string; content: string }) => [e.path, e.content])));
      return json({ sha }, 201);
    }
    if (p === "/git/commits") {
      const sha = `c${commits.size}`;
      commits.set(sha, { ...commits.get(body.parents[0])!, ...trees.get(body.tree)! });
      pushed.push(trees.get(body.tree)!);
      return json({ sha }, 201);
    }
    if (p === "/git/refs/heads/main") return (head = body.sha), json({});
    return json({ message: `unexpected ${method} ${p}` }, 500);
  }) as typeof globalThis.fetch;
  return { fetch, pushed, files: () => commits.get(head)! };
}

const signedIn = (dir: string) =>
  fs.writeFileSync(path.join(dir, "store.json"), JSON.stringify({ [GH.AUTH_KEY]: JSON.stringify({ access_token: "tok" }), [GH.REPO_KEY]: JSON.stringify({ owner: "KealJones", name: "chats", branch: "main" }) }));

test("with beep github set up, a chat pulls the web app's turns before a message and pushes its own after", async () => {
  // A turn the web app saved the day before.
  const ask = newTurn("user", "My cat is named Pickle.", new Date(2026, 10, 29, 9));
  const reply = newTurn("assistant", "Pickle is a great name.", new Date(2026, 10, 29, 9, 1), ask.id);
  const repo = fakeRepo({ [GH.turnPath(ask)]: JSON.stringify({ turns: [ask, reply], packet: "", packetTokens: 0, steps: [{ label: "$ ls", output: "web" }] }) });
  const bodies: string[] = [];
  const fetch = (async (url: string, init: RequestInit = {}) => {
    if (!url.startsWith("https://api.anthropic.com")) return repo.fetch(url, init);
    bodies.push(String(init.body));
    const answer = bodies.length === 1 ? { content: [{ type: "tool_use", id: "t1", name: "bash", input: { command: "echo hi" } }], stop_reason: "tool_use" } : { content: [{ type: "text", text: "Pickle, yes." }], stop_reason: "end_turn" };
    return json({ ...answer, usage: { input_tokens: 10, output_tokens: 5 } });
  }) as typeof globalThis.fetch;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "beep-cli-"));
  signedIn(dir);
  const output = new PassThrough();
  let text = "";
  output.on("data", (d) => (text += d));
  const code = await chat(["--once", "What's my cat called?", "--dir", dir, "--ask", "auto"], { env: { ANTHROPIC_API_KEY: "k" }, output, interactive: false, loadEmbed: async () => undefined, now: () => now, fetch, toolFetch: fetch });
  assert.equal(code, 0, text);
  assert.match(text, /2 turns from GitHub/);

  // The web turn was in the log before the message went out, so the model saw it, and it's kept in the folder whole.
  assert.ok(bodies[0]!.includes("My cat is named Pickle."));
  const log: LogTurn[] = JSON.parse(fs.readFileSync(path.join(dir, "log.json"), "utf8"));
  assert.deepEqual(log.slice(0, 2).map((t) => t.id), [ask.id, reply.id]);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, GH.turnPath(ask)), "utf8")).steps[0].output, "web");

  // One push, with the terminal's exchange and its whole tool record, and the day file with both chats' turns in it.
  assert.equal(repo.pushed.length, 1);
  const mine = log.findLast((t) => t.role === "user")!;
  const record = JSON.parse(repo.files()[GH.turnPath(mine)]!);
  assert.equal(record.turns[1].content, "Pickle, yes.");
  assert.equal(record.steps[0].input.command, "echo hi");
  const days = Object.keys(repo.pushed[0]!).filter((f) => f.startsWith("days/"));
  assert.ok(days.length >= 1);
  assert.ok(!(GH.turnPath(ask) in repo.pushed[0]!), "the web's turn isn't pushed back");

  // Nothing new: the next start costs one request and pushes nothing.
  const again = await chat(["--once", "thanks", "--dir", dir, "--ask", "auto"], { env: { ANTHROPIC_API_KEY: "k" }, output: new PassThrough(), interactive: false, loadEmbed: async () => undefined, now: () => now, fetch, toolFetch: fetch });
  assert.equal(again, 0);
  assert.equal(repo.pushed.length, 2);
  assert.equal(Object.keys(repo.pushed[1]!).filter((f) => f.startsWith("turns/")).length, 1);
});

test("a chat that can't reach GitHub still answers and saves, and says why it didn't sync", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "beep-cli-"));
  signedIn(dir);
  const fetch = (async (url: string) => {
    if (!url.startsWith("https://api.anthropic.com")) throw new TypeError("fetch failed");
    return json({ content: [{ type: "text", text: "Hi!" }], stop_reason: "end_turn", usage: { input_tokens: 10, output_tokens: 5 } });
  }) as typeof globalThis.fetch;
  const output = new PassThrough();
  let text = "";
  output.on("data", (d) => (text += d));
  assert.equal(await chat(["--once", "hello", "--dir", dir], { env: { ANTHROPIC_API_KEY: "k" }, output, interactive: false, loadEmbed: async () => undefined, now: () => now, fetch }), 0);
  assert.match(text, /GitHub sync: fetch failed/);
  assert.match(text, /Hi!/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, "log.json"), "utf8")).length, 2);
});

test("beep github signs in with a code and saves the repo; --off signs out", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "beep-cli-"));
  const repo = fakeRepo();
  const lines: string[] = [];
  assert.equal(await github(["KealJones/chats", "--dir", dir], { fetch: repo.fetch, out: (l) => lines.push(l), sleep: async () => {} }), 0);
  assert.match(lines.join("\n"), /enter ABCD-1234[\s\S]*Signed in to GitHub as KealJones[\s\S]*Syncing with KealJones\/chats/);
  const store = JSON.parse(fs.readFileSync(path.join(dir, "store.json"), "utf8"));
  assert.deepEqual(JSON.parse(store[GH.REPO_KEY]), { owner: "KealJones", name: "chats", branch: "main" });
  assert.equal(await github(["--off", "--dir", dir], { fetch: repo.fetch, out: () => {} }), 0);
  const after = JSON.parse(fs.readFileSync(path.join(dir, "store.json"), "utf8"));
  assert.equal(after[GH.AUTH_KEY], undefined);
  assert.equal(after[GH.REPO_KEY], undefined);
});
