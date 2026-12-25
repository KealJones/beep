import assert from "node:assert/strict";
import { test } from "node:test";
import { migrateDays, newTurn, type LogTurn } from "@beep/core";
import * as GH from "../src/github.ts";
import { trimSteps } from "../src/chat.ts";

function memStore() {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k) };
}

/** A fake relay plus GitHub REST, recording every call. */
function fakeGitHub(opts: { empty?: boolean; conflictOnce?: boolean; publicRepo?: boolean } = {}) {
  const calls: { method: string; url: string; body?: any }[] = [];
  let empty = opts.empty ?? false;
  let conflict = opts.conflictOnce ?? false;
  let polls = 0;
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  const fetch = (async (url: string, init: RequestInit = {}): Promise<Response> => {
    const method = init.method ?? "GET";
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, url, body });
    const p = url.replace(GH.RELAY, "relay:").replace("https://api.github.com", "");
    if (p === "relay:/auth/device") return json({ device_code: "dc", user_code: "ABCD-1234", verification_uri: "https://github.com/login/device", interval: 5 });
    if (p === "relay:/auth/token") return json(++polls < 2 ? { error: "authorization_pending" } : { access_token: "tok", refresh_token: "ref", expires_in: 28800 });
    assert.equal((init.headers as Record<string, string>).Authorization, "Bearer tok");
    if (p === "/user") return json({ login: "KealJones" });
    if (p === "/repos/KealJones/chats") return json({ private: !opts.publicRepo, owner: { login: "KealJones" }, name: "chats", default_branch: "main", permissions: { push: true } });
    if (p === "/repos/KealJones/chats/git/ref/heads/main") return empty ? json({ message: "Git Repository is empty." }, 409) : json({ object: { sha: "c1" } });
    if (p === "/repos/KealJones/chats/contents/.beep.json") return (empty = false), json({}, 201);
    if (p === "/repos/KealJones/chats/git/commits/c1") return json({ tree: { sha: "t1" } });
    if (p === "/repos/KealJones/chats/git/blobs") return json({ sha: "b1" }, 201);
    if (p === "/repos/KealJones/chats/git/trees") return json({ sha: "t2" }, 201);
    if (p === "/repos/KealJones/chats/git/commits") return json({ sha: "c2" }, 201);
    if (p === "/repos/KealJones/chats/git/refs/heads/main") return conflict ? ((conflict = false), json({ message: "Update is not a fast forward" }, 422)) : json({});
    return json({ message: `unexpected ${method} ${p}` }, 500);
  }) as typeof globalThis.fetch;
  return { fetch, calls };
}

const day = "2026/11/27 (Fri)";
// A day from before the turn log, migrated: the same IDs on every browser.
const history = (): LogTurn[] => migrateDays([{ id: day, turns: [{ role: "user", content: "hi" }, { role: "assistant", content: "hey!" }] }]);
const [hi, hey] = history() as [LogTurn, LogTurn];
const packets: GH.Packets = { [hi.id]: { text: "NOTICE\nPACKET ```x```", tokens: 12, model: "claude-opus-5-5", raw: 6, steps: [{ label: "$ ls", output: "a.txt" }] } };
/** Migrated turns are filed under their old day, others under the UTC date in their ID. */
const turnFile = (t: LogTurn) => `turns/${t.legacy ? "2026-11-27" : `${t.id.slice(0, 4)}-${t.id.slice(4, 6)}-${t.id.slice(6, 8)}`}/${t.id}.json`;
const signedInEnv = (fetch: typeof globalThis.fetch) => {
  const env = { store: memStore(), fetch };
  env.store.setItem(GH.AUTH_KEY, JSON.stringify({ access_token: "tok" }));
  env.store.setItem(GH.REPO_KEY, JSON.stringify({ owner: "KealJones", name: "chats", branch: "main" }));
  return env;
};

test("signs in with the device flow and refuses a public repo", async () => {
  const gh = fakeGitHub({ publicRepo: true });
  const env = { store: memStore(), fetch: gh.fetch };
  const flow = await GH.startSignIn(env);
  assert.equal(flow.user_code, "ABCD-1234");
  await GH.finishSignIn(env, flow, undefined, async () => {});
  assert.ok(GH.signedIn(env));
  assert.equal(await GH.login(env), "KealJones");
  await assert.rejects(GH.useRepo(env, "KealJones/chats"), /public/);
  assert.equal(GH.savedRepo(env), null);
});

test("a message said on a call is saved as voice, so it can be told apart later", () => {
  const ask = { ...newTurn("user", "push it", new Date("2026-11-28T12:00:00.000Z")), voice: true };
  const answer = newTurn("assistant", "done", new Date("2026-11-28T12:00:05.000Z"), ask.id);
  const files = GH.changedFiles([ask, answer], {}, new Set());
  assert.equal(JSON.parse(files[turnFile(ask)]!).turns[0].voice, true);
  assert.match(Object.entries(files).find(([path]) => path.startsWith("days/"))![1], /\*\*You \(voice\)\*\*\n\npush it/);
});

test("packet labels say when nothing matched and how many turns went raw", () => {
  assert.equal(GH.packetLabel({ text: "Earlier chat history was left out to fit.", tokens: 9, raw: 2 }), "empty packet, nothing older matched · plus the last 2 turns sent raw");
  assert.equal(GH.packetLabel({ text: "notice\n\nRetrieved:\nstuff", tokens: 40, raw: 0 }), "packet · 40 tokens · no turns sent raw");
  assert.equal(GH.packetLabel({ text: "old\nentry", tokens: 5 }), "packet · 5 tokens");
  assert.equal(GH.packetLabel({ text: "", tokens: 0, raw: 2 }), "no packet · 0 tokens · plus the last 2 turns sent raw");
});

test("finds a chats repo that already has the marker, else one named like beep-chats", async () => {
  const repos = [
    { name: "notes", full_name: "KealJones/notes", private: true, owner: { login: "KealJones" } },
    { name: "beep", full_name: "KealJones/beep", private: false, owner: { login: "KealJones" } },
    { name: "beep-chats", full_name: "KealJones/beep-chats", private: true, owner: { login: "KealJones" } },
  ];
  const run = async (marked: string | null, marker = ".beep.json") => {
    const fetch = (async (url: string): Promise<Response> => {
      const p = url.replace("https://api.github.com", "");
      if (p.startsWith("/user/installations?")) return new Response(JSON.stringify({ installations: [{ id: 7 }] }));
      if (p.startsWith("/user/installations/7/repositories")) return new Response(JSON.stringify({ repositories: repos }));
      if (marked && p === `/repos/${marked}/contents/${marker}`) return new Response("{}");
      return new Response("{}", { status: 404 });
    }) as typeof globalThis.fetch;
    const env = { store: memStore(), fetch };
    env.store.setItem(GH.AUTH_KEY, JSON.stringify({ access_token: "tok" }));
    return GH.findRepo(env);
  };
  assert.equal(await run("KealJones/notes"), "KealJones/notes");
  assert.equal(await run("KealJones/notes", ".long-con.json"), "KealJones/notes"); // a repo set up before the rename
  assert.equal(await run(null), "KealJones/beep-chats");
  repos.pop();
  assert.equal(await run(null), null);
});


test("an empty repo gets its marker, then one commit with the day and the exchange, named by its message's ID", async () => {
  const gh = fakeGitHub({ empty: true });
  const env = { store: memStore(), fetch: gh.fetch };
  env.store.setItem(GH.AUTH_KEY, JSON.stringify({ access_token: "tok" }));
  await GH.useRepo(env, "https://github.com/KealJones/chats");
  assert.equal(await GH.sync(env, history(), packets), 3);
  const tree = gh.calls.find((c) => c.url.endsWith("/git/trees"))!.body;
  assert.equal(tree.base_tree, "t1");
  const files = Object.fromEntries(tree.tree.map((f: { path: string; content: string }) => [f.path, f.content]));
  assert.deepEqual(Object.keys(files).sort(), ["README.md", "days/2026-11-27.md", turnFile(hi)].sort());
  assert.equal(turnFile(hi), `turns/2026-11-27/${hi.id}.json`);
  assert.match(files["days/2026-11-27.md"], /^# 2026\/11\/27 \(Fri\)\n\n\*\*You\*\*\n\nhi[\s\S]*packet · 12 tokens · plus the last 6 turns sent raw · claude-opus-5-5[\s\S]*````text\nNOTICE\nPACKET ```x```\n````[\s\S]*1 tool call/);
  // Both turns exactly as the log stores them, then the packet and tool records.
  assert.deepEqual(JSON.parse(files[turnFile(hi)]), { turns: [hi, hey], model: "claude-opus-5-5", packet: "NOTICE\nPACKET ```x```", packetTokens: 12, rawTurns: 6, steps: [{ label: "$ ls", output: "a.txt" }] });
  assert.deepEqual(JSON.parse(env.store.getItem(GH.SYNCED_KEY)!), [hi.id]);
  // Nothing new: no commit.
  const before = gh.calls.length;
  assert.equal(await GH.sync(env, history(), packets), 0);
  assert.equal(gh.calls.length, before);
});

test("a later turn sends only its day and its own exchange, old per-day sync counts carry over, and it retries when someone else pushed first", async () => {
  const gh = fakeGitHub({ conflictOnce: true });
  const env = signedInEnv(gh.fetch);
  // What a browser recorded before the turn log: two turns of the day were in the repo.
  env.store.setItem(GH.OLD_SYNCED_KEY, JSON.stringify({ [day]: 2 }));
  const again = newTurn("user", "again", new Date(2026, 10, 27, 15));
  const yep = newTurn("assistant", "yep", new Date(2026, 10, 27, 15, 1), again.id);
  const log = [...history(), again, yep];
  assert.deepEqual(GH.unsyncedTurns(env, log), [again]);
  assert.equal(await GH.sync(env, log, packets), 2);
  const trees = gh.calls.filter((c) => c.url.endsWith("/git/trees"));
  assert.equal(trees.length, 2);
  assert.deepEqual(trees[1]!.body.tree.map((f: { path: string }) => f.path), ["days/2026-11-27.md", turnFile(again)]);
  assert.match(trees[1]!.body.tree[0].content, /hi[\s\S]*hey![\s\S]*again[\s\S]*yep/);
  assert.deepEqual(JSON.parse(env.store.getItem(GH.SYNCED_KEY)!), [hi.id, again.id]);
  // An old build in another tab writes its per-day counts again: the IDs are kept apart, so nothing is sent twice.
  env.store.setItem(GH.OLD_SYNCED_KEY, JSON.stringify({ [day]: 2 }));
  assert.deepEqual(GH.unsyncedTurns(env, log), []);
  assert.equal(await GH.sync(env, log, packets), 0);
});

test("attachments go up as blobs under their day, named by the message's ID, even when no text changed", async () => {
  const gh = fakeGitHub();
  const env = signedInEnv(gh.fetch);
  await GH.sync(env, history(), packets);
  const path = GH.attachmentPath(hi, "my cat.jpg");
  assert.equal(path, `attachments/2026-11-27/${hi.id}-my-cat.jpg`);
  assert.equal(await GH.sync(env, history(), packets, new Date(), { [path]: "AAA" }), 1);
  assert.deepEqual(gh.calls.find((c) => c.url.endsWith("/git/blobs"))!.body, { content: "AAA", encoding: "base64" });
  assert.deepEqual(gh.calls.filter((c) => c.url.endsWith("/git/trees")).at(-1)!.body.tree, [{ path, mode: "100644", type: "blob", sha: "b1" }]);
});

test("a pull merges by ID: old-format and new files from other browsers come in once, this browser's own stay, and deleted turns stay deleted", async () => {
  const other = "2026/11/26 (Thu)";
  const old = (d: string, n: number, message: string, answer?: string) => ({ day: d, turn: n, message, answer, packet: `P${n}`, packetTokens: 3 });
  const laptop = newTurn("user", "from the laptop", new Date("2026-11-28T09:30:00.000Z"));
  const laptopReply = newTurn("assistant", "laptop answer", new Date("2026-11-28T09:31:00.000Z"), laptop.id);
  const blobs: Record<string, unknown> = {
    s1: old(day, 1, "hi", "hey!"),
    s2: { ...old(day, 2, "from the phone", "phone answer"), topics: ["beep / phone sync", 7], steps: [{ text: "Reading it.", tool: "bash", input: { command: "cat big.txt" }, label: "$ cat big.txt", output: "y".repeat(5000) }] },
    s3: old(other, 1, "old day", "old answer"),
    s4: { turns: [laptop, laptopReply], packet: "LAPTOP", packetTokens: 2 },
  };
  let gets = 0;
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  const fetch = (async (url: string) => {
    const p = url.replace("https://api.github.com", "");
    gets++;
    if (p === "/repos/KealJones/chats/git/ref/heads/main") return json({ object: { sha: "c9" } });
    if (p === "/repos/KealJones/chats/git/trees/c9?recursive=1")
      return json({
        tree: [
          { path: "days/2026-11-27.md", type: "blob", sha: "d" },
          { path: "turns/2026-11-27/001.json", type: "blob", sha: "s1" },
          { path: "turns/2026-11-27/002.json", type: "blob", sha: "s2" },
          { path: "turns/2026-11-26/001.json", type: "blob", sha: "s3" },
          { path: turnFile(laptop), type: "blob", sha: "s4" },
        ],
      });
    const blob = p.match(/^\/repos\/KealJones\/chats\/git\/blobs\/(\w+)$/);
    if (blob) return json({ content: Buffer.from(JSON.stringify(blobs[blob[1]!])).toString("base64") });
    return json({ message: `unexpected ${p}` }, 500);
  }) as typeof globalThis.fetch;

  // This browser has the day's first exchange (in the repo already, by the old per-day record) and one of its own.
  const env = signedInEnv(fetch);
  env.store.setItem(GH.OLD_SYNCED_KEY, JSON.stringify({ [day]: 2 }));
  const desk = newTurn("user", "desktop only", new Date("2026-11-28T09:00:00.000Z"));
  const deskReply = newTurn("assistant", "desk answer", new Date("2026-11-28T09:00:05.000Z"), desk.id);
  const log = [...history(), desk, deskReply];
  const p: GH.Packets = { [desk.id]: { text: "DESK", tokens: 1 } };
  const kept: Record<string, string> = {};
  assert.equal(await GH.pull(env, log, p, () => true, (k, steps) => (kept[k] = steps[0]!.output!)), 6);
  assert.deepEqual(log.map((t) => t.content), ["old day", "old answer", "hi", "hey!", "from the phone", "phone answer", "desktop only", "desk answer", "from the laptop", "laptop answer"]);
  assert.equal(gets, 2 + 3, "the day's first file was already here, so only three files are fetched");
  // An old file lands on the ID the browser that wrote it got from the migration.
  const phone = log[4]!;
  assert.equal(phone.id, migrateDays([{ id: day, turns: [{ role: "user", content: "hi" }, { role: "assistant", content: "hey!" }, { role: "user", content: "from the phone" }, { role: "assistant", content: "phone answer" }] }])[2]!.id);
  assert.equal(log[5]!.re, phone.id);
  // The whole record goes to keepFull; this browser's packet gets the trimmed copy.
  assert.equal(kept[phone.id]!.length, 5000);
  assert.equal(p[phone.id]!.steps![0]!.truncated, true);
  assert.equal(p[phone.id]!.steps![0]!.text, "Reading it.");
  assert.ok(p[phone.id]!.steps![0]!.output!.length < 4100);
  assert.deepEqual(phone.topics, ["beep / phone sync"], "topics come back, strings only");
  assert.equal(p[phone.id]!.text, "P2");
  assert.equal(p[laptop.id]!.text, "LAPTOP");
  assert.equal(p[desk.id]!.text, "DESK");
  // Only the desktop's own exchange is left to send.
  assert.deepEqual(GH.unsyncedTurns(env, log).map((t) => t.content), ["desktop only"]);

  // The same repo commit again costs one request; pulling it again from scratch adds nothing twice.
  gets = 0;
  assert.equal(await GH.pull(env, log, p), 0);
  assert.equal(gets, 1);
  env.store.removeItem("beep:github-pulled");
  assert.equal(await GH.pull(env, log, p), 0);
  assert.equal(log.length, 10);

  // Deleted turns and days stay deleted.
  const fresh = signedInEnv(fetch);
  GH.skipTurns(fresh, [other, laptop.id]);
  const empty: LogTurn[] = [];
  await GH.pull(fresh, empty, {});
  assert.deepEqual(empty.map((t) => t.content), ["hi", "hey!", "from the phone", "phone answer"]);
});

test("the repo gets each exchange's whole tool record, and the day file shows a long command whole", () => {
  const command = `grep -rn "${"x".repeat(120)}" /home`;
  const whole = [{ tool: "bash", id: "t1", input: { command }, label: `$ ${command.slice(0, 80)}`, output: "z".repeat(6000) }];
  const p: GH.Packets = { [hi.id]: { text: "N", tokens: 1, steps: trimSteps(whole) } };
  const env = { store: memStore() };
  assert.deepEqual(GH.unsyncedTurns(env as never, history()), [hi]);
  const files = GH.changedFiles(history(), p, new Set(), { [hi.id]: whole });
  assert.deepEqual(JSON.parse(files[turnFile(hi)]!).steps, whole);
  assert.ok(files["days/2026-11-27.md"]!.includes(`$ ${command}`));
  // With no whole record at hand, the trimmed copy goes up, marked.
  assert.equal(JSON.parse(GH.changedFiles(history(), p, new Set())[turnFile(hi)]!).steps[0].truncated, true);
});

test("what was said between tool calls goes up whole, and the day file shows it in order like the chat", () => {
  const said = `Let me look. ${"w".repeat(5000)}`;
  const whole = [
    { tool: "bash", id: "t1", input: { command: "ls" }, label: "$ ls", output: "a.txt" },
    { text: said, tool: "bash", id: "t2", input: { command: "cat a.txt" }, label: "$ cat a.txt", output: "x".repeat(6000) },
    { tool: "bash", id: "t3", input: { command: "wc a.txt" }, label: "$ wc a.txt", output: "1" },
  ];
  const ask = newTurn("user", "what's in a.txt?", new Date("2026-11-28T12:00:00.000Z"));
  const answer = newTurn("assistant", "Just x's.", new Date("2026-11-28T12:00:05.000Z"), ask.id);
  const p: GH.Packets = { [ask.id]: { text: "N", tokens: 1, steps: trimSteps(whole) } };
  const files = GH.changedFiles([ask, answer], p, new Set(), { [ask.id]: whole });
  assert.deepEqual(JSON.parse(files[turnFile(ask)]!).steps, whole);
  const md = Object.entries(files).find(([path]) => path.startsWith("days/"))![1];
  // The call before it said anything, then its words with the two calls after, then the reply.
  const at = (s: string) => md.indexOf(s);
  assert.ok(at("1 tool call<") < at(said) && at(said) < at("2 tool calls<") && at("2 tool calls<") < at("Just x's."));
  assert.equal(md.split("**Beep**").length - 1, 2);
  // A turn with no text between calls reads as before: the reply, then one list.
  assert.match(GH.changedFiles(history(), packets, new Set())["days/2026-11-27.md"]!, /\*\*Beep\*\*\n\nhey!\n\n<details><summary>1 tool call<\/summary>/);
});

test("an exchange's prefetched calls go up as structured records, whole", () => {
  const call = { tool: "search_history", id: "toolu_beep_prefetch", input: { query: "boiler" }, label: "searched past chats for “boiler”", output: "q".repeat(6000) };
  const p: GH.Packets = { [hi.id]: { text: "BLOCK", tokens: 9, prefetch: trimSteps([call]) } };
  const files = GH.changedFiles(history(), p, new Set(), { [`${hi.id}:prefetch`]: [call] });
  assert.deepEqual(JSON.parse(files[turnFile(hi)]!).prefetch, [call]);
  assert.match(files["days/2026-11-27.md"]!, /search_history \{"query":"boiler"\}/);
  assert.equal(GH.packetLabel(p[hi.id]!), "packet · 9 tokens · 1 tool call");
});

/** A repo holding these files (path → content), counting blob fetches. */
function repoWith(files: Record<string, unknown>) {
  const fetched: string[] = [];
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  const fetch = (async (url: string) => {
    const p = url.replace("https://api.github.com", "");
    if (p === "/repos/KealJones/chats/git/ref/heads/main") return json({ object: { sha: "c9" } });
    if (p === "/repos/KealJones/chats/git/trees/c9?recursive=1") return json({ tree: Object.keys(files).map((path) => ({ path, type: "blob", sha: Buffer.from(path).toString("hex") })) });
    const blob = p.match(/^\/repos\/KealJones\/chats\/git\/blobs\/(\w+)$/);
    if (blob) {
      const path = Buffer.from(blob[1]!, "hex").toString();
      fetched.push(path);
      return json({ content: Buffer.from(JSON.stringify(files[path])).toString("base64") });
    }
    return json({ message: `unexpected ${p}` }, 500);
  }) as typeof globalThis.fetch;
  return { fetch, fetched };
}

test("a deleted day's old-format files aren't fetched at all", async () => {
  const repo = repoWith({ "turns/2026-11-26/001.json": { day: "2026/11/26 (Thu)", turn: 1, message: "gone", answer: "x" }, "turns/2026-11-26/002.json": { day: "2026/11/26 (Thu)", turn: 2, message: "gone too" } });
  const env = signedInEnv(repo.fetch);
  GH.skipTurns(env, ["2026/11/26 (Thu)"]);
  const log: LogTurn[] = [];
  assert.equal(await GH.pull(env, log, {}), 0);
  assert.deepEqual(repo.fetched, []);
});

test("an old file whose exchange an old build moved to another position comes in once, and counts as synced", async () => {
  // This browser has "b" at index 2; the repo has it at index 4, after the phone's exchange, as an old build's pull left it.
  const log = migrateDays([{ id: day, turns: [{ role: "user", content: "a" }, { role: "assistant", content: "1" }, { role: "user", content: "b" }, { role: "assistant", content: "2" }] }]);
  const old = (n: number, message: string, answer: string) => ({ day, turn: n, message, answer });
  const repo = repoWith({ "turns/2026-11-27/001.json": old(1, "a", "1"), "turns/2026-11-27/002.json": old(2, "phone", "3"), "turns/2026-11-27/003.json": old(3, "b", "2") });
  const env = signedInEnv(repo.fetch);
  env.store.setItem(GH.OLD_SYNCED_KEY, JSON.stringify({ [day]: 2 }));
  assert.equal(await GH.pull(env, log, {}), 2);
  assert.deepEqual(log.map((t) => t.content).sort(), ["1", "2", "3", "a", "b", "phone"]);
  // "b" is in the repo (at another position), so it isn't sent again.
  assert.deepEqual(GH.unsyncedTurns(env, log), []);
});

test("a turn's topics go up with it, on the message as the log keeps it", () => {
  const h = history();
  h[0]!.topics = ["beep / nested topics"];
  assert.deepEqual(JSON.parse(GH.changedFiles(h, {}, new Set())[turnFile(hi)]!).turns[0].topics, ["beep / nested topics"]);
  assert.equal(JSON.parse(GH.changedFiles(history(), {}, new Set())[turnFile(hi)]!).turns[0].topics, undefined);
});

test("other JSON files in the repo, like the note marks, go to their handlers on a pull", async () => {
  const repo = repoWith({ "note-marks.json": { a: { removed: true, at: 1 } } });
  const got: unknown[] = [];
  assert.equal(await GH.pull(signedInEnv(repo.fetch), [], {}, () => true, undefined, { "note-marks.json": (json) => got.push(json) }), 0);
  assert.deepEqual(got, [{ a: { removed: true, at: 1 } }]);
});

test("a save on top of another device's commit doesn't count that commit as pulled", async () => {
  const PULLED = "beep:github-pulled";
  const env = signedInEnv(fakeGitHub().fetch);
  await GH.sync(env, history(), packets);
  assert.equal(env.store.getItem(PULLED), null, "c1 was never pulled, so the next pull still looks");
  const upToDate = signedInEnv(fakeGitHub().fetch);
  upToDate.store.setItem(PULLED, JSON.stringify("c1"));
  await GH.sync(upToDate, history(), packets);
  assert.equal(upToDate.store.getItem(PULLED), JSON.stringify("c2"));
});

test("a whole file that fails to load stops the pull and is tried again, rather than counting as empty", async () => {
  const repo = repoWith({ "note-marks.json": { a: { removed: true, at: 1 } } });
  let down = true;
  const env = signedInEnv((async (url: string, init?: RequestInit) => (down && url.includes("/git/blobs/") ? new Response("{}", { status: 502 }) : repo.fetch(url, init))) as typeof fetch);
  const got: unknown[] = [];
  const pull = () => GH.pull(env, [], {}, () => true, undefined, { "note-marks.json": (json) => got.push(json) });
  await assert.rejects(pull());
  assert.deepEqual(got, []);
  down = false;
  await pull();
  assert.deepEqual(got, [{ a: { removed: true, at: 1 } }]);
});

test("calls that need a new token at once share one refresh, and a relay that's down doesn't sign anyone out", async () => {
  const at = (over: object) => JSON.stringify({ access_token: "old", refresh_token: "r1", expires_at: Date.now() - 1, ...over });
  let refreshes = 0;
  let down = true;
  const store = memStore();
  const fetch = (async (url: string, init: RequestInit) => {
    if (!url.startsWith(GH.RELAY)) return new Response(JSON.stringify({ login: (init.headers as Record<string, string>).Authorization }));
    refreshes++;
    return down ? new Response("", { status: 503 }) : new Response(JSON.stringify({ access_token: "new", refresh_token: "r2", expires_in: 28800 }));
  }) as typeof globalThis.fetch;
  const env = { store, fetch };
  store.setItem(GH.AUTH_KEY, at({}));
  await assert.rejects(GH.gh(env, "/user"), /tried again/);
  assert.ok(GH.signedIn(env));
  down = false;
  refreshes = 0;
  const both = await Promise.all([GH.gh(env, "/user"), GH.gh(env, "/user")]);
  assert.deepEqual([both.map((b) => b.login), refreshes], [["Bearer new", "Bearer new"], 1]);
});
