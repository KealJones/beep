import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { PREFETCH_ID, type Session } from "@beep/core";
import { dayLabel, SYSTEM } from "@beep/web/chat";
import { chat, type ChatIO } from "../src/chat.ts";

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
  const done = chat([...argv, "--dir", dir], { env: { ANTHROPIC_API_KEY: "k" }, output, interactive: false, loadEmbed: async () => undefined, now: () => now, ...io });
  return { dir, done, text: () => text, output };
}
const read = (dir: string, name: string) => JSON.parse(fs.readFileSync(path.join(dir, name), "utf8"));

test("--once runs the web chat's turn, prints the packet line and answer, and saves in the web app's shapes", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "beep-cli-"));
  const old: Session = { id: "2026/11/20 (Fri)", date: "2026/11/20 (Fri)", turns: [{ role: "user", content: "My dog Biscuit hates the vacuum." }, { role: "assistant", content: "Poor Biscuit." }] };
  fs.writeFileSync(path.join(dir, "history.json"), JSON.stringify([old]));
  const api = fakeApi(say("Probably, yes."));
  const r = run(["--once", "Does Biscuit still hate the vacuum?"], { dir, fetch: api.fetch });
  assert.equal(await r.done, 0);

  // What went out is the web chat's request: its system prompt, its tools, the packet, then the search as a tool call.
  const body = api.bodies[0]!;
  assert.equal(body.model, "claude-sonnet-5-5");
  assert.ok(body.system[0]!.text.startsWith(SYSTEM));
  assert.deepEqual(body.tools.map((t) => t.name), ["bash", "search_history", "find_code", "web_search", "web_fetch"]);
  assert.match(String(body.messages[0]!.content), /^<packet>/);
  assert.deepEqual(body.messages.at(-2)!.content, [{ type: "tool_use", id: PREFETCH_ID, name: "search_history", input: { query: "Does Biscuit still hate the vacuum?" } }]);

  assert.match(r.text(), /packet · \d+ tokens · 1 tool call · no turns sent raw/);
  assert.match(r.text(), /searched past chats for “Does Biscuit still hate the vacuum\?”/);
  assert.match(r.text(), /\nProbably, yes\.\n/);
  assert.doesNotMatch(r.text(), /Biscuit hates the vacuum/, "the packet's contents only show with --packet");

  const history: Session[] = read(dir, "history.json");
  assert.deepEqual(history.at(-1), { id: today, date: today, turns: [{ role: "user", content: "Does Biscuit still hate the vacuum?" }, { role: "assistant", content: "Probably, yes." }] });
  const packet = read(dir, "packets.json")[`${today}#0`];
  assert.equal(packet.model, "claude-sonnet-5-5");
  assert.equal(packet.prefetch[0].tool, "search_history");
  const record = read(dir, "turns/2026-11-30/001.json");
  assert.equal(record.message, "Does Biscuit still hate the vacuum?");
  assert.equal(record.answer, "Probably, yes.");
  assert.match(record.prefetch[0].output, /Biscuit hates the vacuum/);
  assert.match(fs.readFileSync(path.join(dir, "days/2026-11-30.md"), "utf8"), /\*\*Beep\*\*\n\nProbably, yes\./);
  assert.deepEqual(read(dir, "synced.json"), { "2026/11/20 (Fri)": 2, [today]: 2 });
  assert.equal(read(dir, "spend.json").length, 1);
});

test("--packet shows the whole packet and what its lookups returned", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "beep-cli-"));
  fs.writeFileSync(path.join(dir, "history.json"), JSON.stringify([{ id: "2026/11/20 (Fri)", date: "2026/11/20 (Fri)", turns: [{ role: "user", content: "My dog Biscuit hates the vacuum." }, { role: "assistant", content: "Poor Biscuit." }] }]));
  const r = run(["--once", "Does Biscuit still hate the vacuum?", "--packet"], { dir, fetch: fakeApi(say("Yes.")).fetch });
  assert.equal(await r.done, 0);
  assert.match(r.text(), /Earlier chat history \(since 2026\/11\/20 \(Fri\)\) was left out/);
  assert.match(r.text(), /searched past chats for “Does Biscuit still hate the vacuum\?”\n    ### 2026\/11\/20 \(Fri\)[^\n]*\n    user: My dog Biscuit hates the vacuum\./);
});

test("a bash call that overwrites a file asks first; with no terminal it's refused and the refusal is saved", async () => {
  const api = fakeApi(bash("echo hi > note.txt"), say("Couldn't write it."));
  const r = run(["--once", "write a note"], { fetch: api.fetch });
  assert.equal(await r.done, 0);
  assert.match(r.text(), /Run this command\?\n    echo hi > note.txt\n/);
  assert.match(r.text(), /Not allowed/);
  assert.match(r.text(), /\$ echo hi > note.txt  \[error\]/);
  assert.equal(fs.existsSync(path.join(r.dir, "home/note.txt")), false);
  assert.equal(read(r.dir, "turns/2026-11-30/001.json").steps[0].output, "The user said no to this.");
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
  assert.equal(read(r.dir, "history.json")[0].turns.length, 4);
});

test("a chat reads messages line by line, each a turn, and the next turn sends today's turns raw", async () => {
  const input = new PassThrough();
  const api = fakeApi(say("hello"), say("still here"));
  const r = run([], { fetch: api.fetch, input });
  input.end("hi\nagain\n/exit\n");
  assert.equal(await r.done, 0);
  assert.equal(api.bodies.length, 2);
  assert.deepEqual(api.bodies[1]!.messages.map((m) => m.content), ["hi", "hello", "again"]);
  assert.match(r.text(), /no packet · 0 tokens · plus the last 2 turns sent raw/);
  assert.equal(read(r.dir, "history.json")[0].turns.length, 4);
});

test("a failed call prints the error, saves nothing and exits 1; no key or a bad flag exits 1 before any call", async () => {
  const fail = (async () => new Response(JSON.stringify({ error: { message: "invalid x-api-key" } }), { status: 401 })) as unknown as typeof fetch;
  const r = run(["--once", "hi"], { fetch: fail });
  assert.equal(await r.done, 1);
  assert.match(r.text(), /Error: invalid x-api-key/);
  assert.equal(fs.existsSync(path.join(r.dir, "history.json")), false);

  const api = fakeApi(say("x"));
  assert.equal(await run(["--once", "hi"], { fetch: api.fetch, env: {} }).done, 1);
  assert.equal(await run(["--once", "hi", "--ask", "sometimes"], { fetch: api.fetch }).done, 1);
  assert.equal(api.bodies.length, 0);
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
