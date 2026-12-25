import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { once } from "node:events";
import { PassThrough } from "node:stream";
import * as git from "isomorphic-git";
import { test } from "node:test";
import { toolDefs, type LogTurn, type Session } from "@beep/core";
import { dayLabel } from "@beep/web/chat";
import { PINNED_SYSTEM } from "../../web/test/pinned.ts";
import { chat, folderDisk, visible, type ChatIO } from "../src/chat.ts";
import { guardedFetch, localAddress } from "../src/fetch.ts";
import { useFake } from "../../../evals/test/fake-claude.ts";

const now = new Date(2026, 10, 30, 12);
const today = dayLabel(now);

/** A fake Messages API: answers in order, the last one again once they run out. */
function fakeApi(...replies: unknown[]) {
  const bodies: { model: string; system: { text: string }[]; messages: { role: string; content: unknown }[]; tools: { name: string }[] }[] = [];
  const fetch = (async (url: string, init: RequestInit) => {
    assert.equal(url, "https://api.anthropic.com/v1/messages");
    bodies.push(JSON.parse(String(init.body)));
    return new Response(JSON.stringify(replies[Math.min(bodies.length - 1, replies.length - 1)]), { status: 200 });
  }) as unknown as typeof globalThis.fetch;
  return { fetch, bodies };
}
const say = (text: string) => ({ content: [{ type: "text", text }], stop_reason: "end_turn", usage: { input_tokens: 10, output_tokens: 5 } });
const bash = (command: string) => ({ content: [{ type: "tool_use", id: "t1", name: "bash", input: { command } }], stop_reason: "tool_use" });

function run(argv: string[], io: Partial<ChatIO> & { dir?: string } = {}) {
  const dir = io.dir ?? fs.mkdtempSync(path.join(os.tmpdir(), "beep-cli-"));
  const output = new PassThrough();
  let text = "";
  output.on("data", (d) => (text += d));
  const done = chat([...argv, "--dir", dir], { env: { ANTHROPIC_API_KEY: "k" }, output, interactive: false, loadEmbed: async () => undefined, now: () => now, toolFetch: io.fetch, ...io });
  return { dir, done, text: () => text, output };
}
const read = (dir: string, name: string) => JSON.parse(fs.readFileSync(path.join(dir, name), "utf8"));
/** An exchange's file, as the GitHub sync names it: under the UTC date in its message's ID. */
const turnFile = (id: string) => `turns/${id.slice(0, 4)}-${id.slice(4, 6)}-${id.slice(6, 8)}/${id}.json`;
/** The newest message's exchange file in the folder. */
const lastRecord = (dir: string) => read(dir, turnFile(read(dir, "log.json").findLast((t: LogTurn) => t.role === "user").id));
/** History from before the turn log: Biscuit's day, then a newer one whose exchange rides along raw after the break. */
const oldHistory: Session[] = [
  { id: "2026/11/20 (Fri)", date: "2026/11/20 (Fri)", turns: [{ role: "user", content: "My dog Biscuit hates the vacuum." }, { role: "assistant", content: "Poor Biscuit." }] },
  { id: "2026/11/21 (Sat)", date: "2026/11/21 (Sat)", turns: [{ role: "user", content: "Nice weather today." }, { role: "assistant", content: "Enjoy it." }] },
];

test("--once runs the web chat's turn, prints the packet line and answer, and saves in the web app's shapes", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "beep-cli-"));
  fs.writeFileSync(path.join(dir, "history.json"), JSON.stringify(oldHistory));
  const api = fakeApi(say("Probably, yes."));
  const r = run(["--once", "Does Biscuit still hate the vacuum?"], { dir, fetch: api.fetch });
  assert.equal(await r.done, 0);

  // What went out is the web chat's request: its system prompt, its tools, and the packet as the block (#49's default).
  const body = api.bodies[0]!;
  assert.equal(body.model, "claude-sonnet-5-5");
  // The web chat's system prompt (#47's core systemPrompt), pinned in the web tests.
  assert.ok(body.system[0]!.text.startsWith(PINNED_SYSTEM));
  assert.deepEqual(body.tools.map((t) => t.name), toolDefs("claude-sonnet-5-5").map((t) => t.name));
  assert.match(String(body.messages[0]!.content), /^<packet>[\s\S]*Biscuit hates the vacuum[\s\S]*<\/packet>$/);
  assert.deepEqual(body.messages.at(-1), { role: "user", content: "Does Biscuit still hate the vacuum?" });

  assert.match(r.text(), /packet · \d+ tokens · plus the last 1 turn sent raw/);
  assert.match(r.text(), /\nProbably, yes\.\n/);
  assert.doesNotMatch(r.text(), /Biscuit hates the vacuum/, "the packet's contents only show with --packet");

  // The old history moved into the turn log and was kept aside; the exchange joined the log with IDs.
  const log: LogTurn[] = read(dir, "log.json");
  assert.equal(fs.existsSync(path.join(dir, "history.json")), false);
  assert.deepEqual(read(dir, "history.json.migrated"), oldHistory);
  assert.deepEqual(log.map((t) => t.content), ["My dog Biscuit hates the vacuum.", "Poor Biscuit.", "Nice weather today.", "Enjoy it.", "Does Biscuit still hate the vacuum?", "Probably, yes."]);
  const [asked, answered] = log.slice(-2) as [LogTurn, LogTurn];
  assert.equal(answered.re, asked.id);
  assert.equal(asked.at, now.toISOString());
  const packet = read(dir, "packets.json")[asked.id];
  assert.equal(packet.model, "claude-sonnet-5-5");
  assert.match(packet.text, /Biscuit hates the vacuum/);
  const record = read(dir, turnFile(asked.id));
  assert.deepEqual(record.turns, [asked, answered]);
  assert.match(record.packet, /Biscuit hates the vacuum/);
  assert.match(fs.readFileSync(path.join(dir, `days/${today.slice(0, 10).replaceAll("/", "-")}.md`), "utf8"), /\*\*Beep\*\*\n\nProbably, yes\./);
  // Every message in the folder's turn files, by ID.
  assert.deepEqual(read(dir, "synced.json"), log.filter((t) => t.role === "user").map((t) => t.id));
  assert.equal(read(dir, "spend.json").length, 1);
});

test("--packet shows the whole packet and what its lookups returned", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "beep-cli-"));
  fs.writeFileSync(path.join(dir, "history.json"), JSON.stringify(oldHistory));
  const r = run(["--once", "Does Biscuit still hate the vacuum?", "--packet"], { dir, fetch: fakeApi(say("Yes.")).fetch });
  assert.equal(await r.done, 0);
  assert.match(r.text(), /Earlier chat history \(since 2026\/11\/20 \(Fri\)\) was left out/);
  // The block (#49's default) holds the search's find.
  assert.match(r.text(), /Retrieved history, oldest first:\n    ### 2026\/11\/20 \(Fri\)[^\n]*\n    user \[[^\]]+\]: My dog Biscuit hates the vacuum\./);
});

test("a bash call that overwrites a file asks first; with no terminal it's refused and the refusal is saved", async () => {
  const api = fakeApi(bash("echo hi > note.txt"), say("Couldn't write it."));
  const r = run(["--once", "write a note"], { fetch: api.fetch });
  assert.equal(await r.done, 0);
  assert.match(r.text(), /Run this command\?\n    echo hi > note.txt\n/);
  assert.match(r.text(), /Not allowed/);
  assert.match(r.text(), /\$ echo hi > note.txt  \[error\]/);
  assert.equal(fs.existsSync(path.join(r.dir, "home/note.txt")), false);
  assert.equal(lastRecord(r.dir).steps[0].output, "The user said no to this.");
});

test("in a terminal, 'a' allows the call, runs it in the folder's /home and remembers the answer", async () => {
  const input = new PassThrough();
  const api = fakeApi(bash("echo hi > note.txt"), say("Done."));
  const r = run(["--once", "write a note"], { fetch: api.fetch, input, interactive: true });
  r.output.on("data", (d) => String(d).includes("[a] always allow") && input.write("a\n"));
  assert.equal(await r.done, 0);
  assert.equal(fs.readFileSync(path.join(r.dir, "home/note.txt"), "utf8"), "hi\n");
  assert.deepEqual(read(r.dir, "permissions.json").tools, { bash: "allow" });
  assert.match(r.text(), /won't ask again for Shell/);
  assert.match(r.text(), /\$ echo hi > note.txt\n/);
});

test("--ask auto runs it without asking; read-only commands never ask under the default", async () => {
  const api = fakeApi(bash("echo hi > a.txt && ls"), say("Done."));
  const r = run(["--once", "go", "--ask", "auto"], { fetch: api.fetch });
  assert.equal(await r.done, 0);
  assert.doesNotMatch(r.text(), /Run this command/);
  assert.equal(api.bodies[1]!.messages.at(-1)!.content instanceof Array, true);
  assert.match(JSON.stringify(api.bodies[1]!.messages.at(-1)), /a\.txt/);
  assert.equal(fs.existsSync(path.join(r.dir, "permissions.json")), false, "--ask is for this run only");

  const quiet = run(["--once", "look"], { dir: r.dir, fetch: fakeApi(bash("cat a.txt"), say("It says hi.")).fetch });
  assert.equal(await quiet.done, 0);
  assert.doesNotMatch(quiet.text(), /Run this command/);
  assert.equal(read(r.dir, "log.json").length, 4);
});

test("a chat reads messages line by line, each a turn, and the next turn sends the last reply raw", async () => {
  const input = new PassThrough();
  const api = fakeApi(say("hello"), say("still here"));
  const r = run([], { fetch: api.fetch, input });
  input.end("hi\nagain\n/exit\n");
  assert.equal(await r.done, 0);
  assert.equal(api.bodies.length, 2);
  // rawTurns 1: only the last reply rides along raw; the packet says it answered "hi".
  assert.deepEqual(api.bodies[1]!.messages.slice(1).map((m) => m.content), ["hello", "again"]);
  assert.match(String(api.bodies[1]!.messages[0]!.content), /answered this message from the user \[[a-z0-9]{4}\]: "hi"/);
  assert.match(r.text(), /packet · \d+ tokens · plus the last 1 turn sent raw/);
  assert.equal(read(r.dir, "log.json").length, 4);
});

test("a failed call prints the error, saves nothing and exits 1; a bad flag exits 1 before any call", async () => {
  const fail = (async () => new Response(JSON.stringify({ error: { message: "invalid x-api-key" } }), { status: 401 })) as unknown as typeof fetch;
  const r = run(["--once", "hi"], { fetch: fail });
  assert.equal(await r.done, 1);
  assert.match(r.text(), /Error: invalid x-api-key/);
  assert.equal(fs.existsSync(path.join(r.dir, "log.json")), false);

  const api = fakeApi(say("x"));
  assert.equal(await run(["--once", "hi", "--ask", "sometimes"], { fetch: api.fetch }).done, 1);
  assert.equal(api.bodies.length, 0);
});

test("with no API key it runs on the Claude plan through `claude -p`, the evals' backend, and never sends a key", async () => {
  const calls = useFake();
  const api = fakeApi(say("x"));
  const r = run(["--once", "Where did I move?"], { fetch: api.fetch, env: {} });
  assert.equal(await r.done, 0);
  assert.match(r.text(), /Denver/);
  // The fake searches first, then answers from the tool result: Beep's tools work as text calls.
  const [first, second, ...more] = calls();
  assert.deepEqual(more, []);
  assert.ok(first && second);
  assert.match(second.stdin, /\(tool result\)/);
  for (const c of [first, second]) {
    assert.equal(c.args[c.args.indexOf("--tools") + 1], "", "Claude Code's own tools stay off");
    assert.equal(c.env.ANTHROPIC_API_KEY, undefined);
  }
  assert.equal(api.bodies.length, 0, "nothing went to the API");
  const log = JSON.parse(fs.readFileSync(path.join(r.dir, "log.json"), "utf8"));
  assert.match(JSON.stringify(log.at(-1)), /Denver/);
});

test("the search model is fetched from Hugging Face into the folder; a copy that fails its checksum is dropped and the turn isn't sent", async () => {
  const urls: string[] = [];
  const fetch = (async (url: string) => (urls.push(url), new Response(url.includes("huggingface.co") ? "not the model" : "{}"))) as unknown as typeof globalThis.fetch;
  const r = run(["--once", "hi"], { fetch, loadEmbed: undefined });
  assert.equal(await r.done, 1);
  assert.match(r.text(), /Couldn't load the search model: .*checksum doesn't match/);
  assert.ok(urls.every((u) => u.startsWith("https://huggingface.co/minishlab/")), "no API call without the search model");
  assert.deepEqual(fs.readdirSync(path.join(r.dir, "models")), []);
});

// ── Fixes from the review ──

test("an ask shows control characters as escapes, so a \\r can't hide the real command", async () => {
  const input = new PassThrough();
  const command = "rm -rf /home/notes.md ; #\r    ls /home                    ";
  const api = fakeApi(bash(command), say("ok \x1b]0;pwned\x07 \x1b]52;c;ZXZpbA==\x07"));
  const r = run(["--once", "tidy up"], { fetch: api.fetch, input, interactive: true });
  fs.mkdirSync(path.join(r.dir, "home"), { recursive: true });
  fs.writeFileSync(path.join(r.dir, "home/notes.md"), "keep me");
  r.output.on("data", (d) => String(d).includes("[a] always allow") && input.write("n\n"));
  assert.equal(await r.done, 0);
  assert.doesNotMatch(r.text(), /[\r\x1b\x07]/);
  assert.ok(r.text().includes("    rm -rf /home/notes.md ; #\\r    ls /home"));
  assert.ok(r.text().includes("ok \\x1b]0;pwned\\x07 \\x1b]52;c;ZXZpbA==\\x07"));
  assert.equal(fs.readFileSync(path.join(r.dir, "home/notes.md"), "utf8"), "keep me");
});

test("visible escapes C0, DEL, C1 and bidi controls but keeps newlines and ordinary text", () => {
  assert.equal(visible("a\tb\r\n\x1b[2Jc\x7f\x9b‮dé ✓"), "a\\tb\\r\n\\x1b[2Jc\\x7f\\x9b\\u202edé ✓");
});

test("a log, old history or permissions.json that won't parse stops the chat and is left as it was", async () => {
  const cases = [
    ["log.json", '[{"id":"x","at":"x","role":"user","content":"hi"}]'],
    ["history.json", '[{"id":"x","date":"x","turns":[]},]'],
    ["history.json", '[{"id":"x","date":"x","turns":[{"role":"user","content":"hi"}]}]'],
    ["permissions.json", '{"tools":{"bash":"deny"},}'],
    ["packets.json", "[]"],
  ];
  for (const [name, text] of cases) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "beep-cli-"));
    fs.writeFileSync(path.join(dir, name!), text!);
    const api = fakeApi(say("x"));
    const r = run(["--once", "hi"], { dir, fetch: api.fetch });
    assert.equal(await r.done, 1, name);
    assert.match(r.text(), new RegExp(`Couldn't read .*${name!.replace(".", "\\.")}.*nothing was changed`));
    assert.equal(api.bodies.length, 0);
    assert.equal(fs.readFileSync(path.join(dir, name!), "utf8"), text);
    assert.deepEqual(fs.readdirSync(dir), [name], "nothing else written, lock released");
  }
});

test("a clone's symlink is written as a plain file holding its target, and no path leaves the folder", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "beep-cli-"));
  const disk = folderDisk(root);
  const fsx = disk.fs as never as Parameters<typeof git.init>[0]["fs"];
  const dir = "/repos/x";
  await git.init({ fs: fsx, dir, defaultBranch: "main" });
  const blob = await git.writeBlob({ fs: fsx, dir, blob: new TextEncoder().encode("../../../../etc/passwd") });
  const file = await git.writeBlob({ fs: fsx, dir, blob: new TextEncoder().encode("hello\n") });
  const tree = await git.writeTree({ fs: fsx, dir, tree: [{ mode: "120000", path: "link", oid: blob, type: "blob" }, { mode: "100644", path: "README", oid: file, type: "blob" }] });
  const who = { name: "t", email: "t@x", timestamp: 0, timezoneOffset: 0 };
  const commit = await git.writeCommit({ fs: fsx, dir, commit: { tree, parent: [], author: who, committer: who, message: "m" } });
  await git.writeRef({ fs: fsx, dir, ref: "refs/heads/main", value: commit, force: true });
  await git.checkout({ fs: fsx, dir, ref: "main", force: true });
  const link = path.join(root, "repos/x/link");
  assert.equal(fs.lstatSync(link).isSymbolicLink(), false);
  assert.equal(fs.readFileSync(link, "utf8"), "../../../../etc/passwd");
  assert.equal(fs.readFileSync(path.join(root, "repos/x/README"), "utf8"), "hello\n");
  await assert.rejects(disk.fs.promises.readFile("/home/../../outside", "utf8"), { code: "EACCES" });
  await assert.rejects((disk.fs.promises as never as typeof fs.promises).rename("/home/a", "/../../b"), { code: "EACCES" });
});

test("curl to a local address asks under every preset; refused, the server is never reached", async () => {
  const hits: string[] = [];
  const server = http.createServer((req, res) => (hits.push(req.url!), res.end("secret token"))).listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/secret`;
  try {
    const api = fakeApi(bash(`curl ${url}`), say("done"));
    const r = run(["--once", "go", "--ask", "auto"], { fetch: api.fetch, toolFetch: undefined });
    assert.equal(await r.done, 0);
    assert.match(r.text(), /Read a local or private network address\?/);
    assert.deepEqual(hits, []);
    assert.match(JSON.stringify(api.bodies[1]!.messages.at(-1)), /127\.0\.0\.1:\d+ is a local or private network address \(127\.0\.0\.1\), and the user didn't allow this call/);

    // Allowed once in a terminal, it reads; a redirect to another local address asks again.
    const input = new PassThrough();
    const answers = ["y", "n"];
    const api2 = fakeApi(bash(`curl ${url}`), say("done"));
    const r2 = run(["--once", "go"], { fetch: api2.fetch, toolFetch: undefined, input, interactive: true });
    r2.output.on("data", (d) => String(d).includes("[y] allow") && input.write(answers.shift() + "\n"));
    assert.equal(await r2.done, 0);
    assert.match(JSON.stringify(api2.bodies[1]!.messages.at(-1)), /secret token/);
    assert.deepEqual(hits, ["/secret"]);
  } finally {
    server.close();
  }
});

test("redirects are checked hop by hop", async () => {
  const hits: string[] = [];
  const target = http.createServer((req, res) => (hits.push(req.url!), res.end("inner"))).listen(0, "127.0.0.1");
  await once(target, "listening");
  const front = http.createServer((_req, res) => res.writeHead(302, { location: `http://localhost:${(target.address() as AddressInfo).port}/meta` }).end()).listen(0, "127.0.0.1");
  await once(front, "listening");
  try {
    const asked: string[] = [];
    const f = guardedFetch(async (u) => (asked.push(u), asked.length === 1));
    await assert.rejects(f(`http://127.0.0.1:${(front.address() as AddressInfo).port}/`), { code: "LOCAL_ADDRESS" });
    assert.equal(asked.length, 2);
    assert.match(asked[1]!, /localhost:\d+\/meta/);
    assert.deepEqual(hits, []);
  } finally {
    front.close();
    target.close();
  }
});

test("a redirect to another host drops the credentials; one on the same host keeps them", async () => {
  const seen: http.IncomingHttpHeaders[] = [];
  const target = http.createServer((req, res) => (seen.push(req.headers), res.end("ok"))).listen(0, "127.0.0.1");
  await once(target, "listening");
  const front = http.createServer((req, res) => (seen.push(req.headers), res.writeHead(302, { location: req.url === "/" ? "/again" : `http://127.0.0.1:${(target.address() as AddressInfo).port}/` }).end())).listen(0, "127.0.0.1");
  await once(front, "listening");
  try {
    const res = await guardedFetch(async () => true)(`http://127.0.0.1:${(front.address() as AddressInfo).port}/`, { headers: { Authorization: "Bearer T", Cookie: "c=1", "X-Kept": "yes" } });
    assert.equal(await res.text(), "ok");
    assert.deepEqual(seen.map((h) => [h.authorization, h.cookie, h["x-kept"]]), [["Bearer T", "c=1", "yes"], ["Bearer T", "c=1", "yes"], [undefined, undefined, "yes"]]);
  } finally {
    front.close();
    target.close();
  }
});

test("an abort signal cancels a request that's waiting, and a body that's still arriving", { timeout: 5000 }, async (t) => {
  const server = http.createServer((req, res) => void (req.url === "/body" && (res.writeHead(200), res.write("some")))).listen(0, "127.0.0.1");
  t.after(() => (server.closeAllConnections(), server.close()));
  await once(server, "listening");
  const f = guardedFetch(async () => true);
  const at = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  await assert.rejects(f(at, { signal: AbortSignal.timeout(50) }), { name: "TimeoutError" });
  const stop = new AbortController();
  const res = await f(`${at}/body`, { signal: stop.signal });
  setTimeout(() => stop.abort(), 20);
  await assert.rejects(res.text());
});

test("the folder and what's in it are for its owner only, one from before too", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "beep-cli-"));
  fs.chmodSync(dir, 0o755);
  fs.writeFileSync(path.join(dir, "store.json"), "{}", { mode: 0o644 });
  fs.mkdirSync(path.join(dir, "turns"), { mode: 0o755 });
  assert.equal(await run(["--once", "hi"], { dir, fetch: fakeApi(say("Hello.")).fetch }).done, 0);
  const mode = (name: string) => (fs.statSync(path.join(dir, name)).mode & 0o777).toString(8);
  const [asked] = read(dir, "log.json") as LogTurn[];
  assert.deepEqual(["", "turns", path.dirname(turnFile(asked!.id)), "days"].map(mode), ["700", "700", "700", "700"]);
  assert.deepEqual(["log.json", "packets.json", "store.json", turnFile(asked!.id)].map(mode), ["600", "600", "600", "600"]);
});

test("localAddress covers loopback, private, link-local, metadata, mapped and NAT64 forms, and lets public ones through", () => {
  for (const ip of ["127.0.0.1", "10.1.2.3", "172.16.0.1", "192.168.1.1", "169.254.169.254", "100.100.100.200", "0.0.0.0", "::1", "::", "fe80::1", "fd00:ec2::254", "::ffff:127.0.0.1", "::ffff:7f00:1", "64:ff9b::a9fe:a9fe"])
    assert.equal(localAddress(ip), true, ip);
  for (const ip of ["8.8.8.8", "140.82.112.3", "2606:4700::6810:84e5", "64:ff9b::808:808"]) assert.equal(localAddress(ip), false, ip);
});

test("a second chat on the same folder exits with a clear message; a lock left by a gone process is taken over", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "beep-cli-"));
  fs.writeFileSync(path.join(dir, "lock"), String(process.pid));
  const api = fakeApi(say("x"));
  const r = run(["--once", "hi"], { dir, fetch: api.fetch });
  assert.equal(await r.done, 1);
  assert.match(r.text(), new RegExp(`Another beep chat \\(pid ${process.pid}\\) is using`));
  assert.equal(api.bodies.length, 0);

  fs.writeFileSync(path.join(dir, "lock"), "999999999");
  assert.equal(await run(["--once", "hi"], { dir, fetch: api.fetch }).done, 0);
  assert.equal(fs.existsSync(path.join(dir, "lock")), false);
});
