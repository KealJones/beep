import assert from "node:assert/strict";
import { test } from "node:test";
import { PROFILES } from "@beep/core";
import * as GH from "../src/github.ts";
import * as P from "../src/permissions.ts";
import { FILE, permissionsOf, providerSetting, PROVIDERS, runConfig, Settings, STORE_KEY, type Doc } from "../src/settings.ts";
import { runTool, type ToolContext } from "../src/tools.ts";
import { tempDisk } from "./disk.ts";

function memStore(init: Record<string, string> = {}) {
  const m = new Map(Object.entries(init));
  return { m, getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k) };
}
/** A device: its own storage and its own clock. */
function device(init: Record<string, string> = {}) {
  const store = memStore(init);
  const clock = { t: 1000 };
  return { store, clock, s: new Settings(store, () => clock.t) };
}

test("values older versions kept under their own keys move into the registry once, and nothing is lost", () => {
  const { store, s } = device({
    "beep:key": "sk-ant-secret",
    "beep:model": "claude-opus-5-5",
    "beep:raw-turns": "3",
    "beep:permissions": JSON.stringify({ preset: "ask", tools: { bash: "deny" }, sites: { "x.com": "allow" }, capPerHour: 5, grants: ["push a/b main"] }),
    "beep:muted-rules": JSON.stringify(["always say hi"]),
    "beep:vocab": "get hub → GitHub",
    "beep:voice": "bf_emma",
    "beep:speed": "1.2",
    "beep:pause": "1.6",
    "beep:sounds": "0",
    "beep:sidebar": "1",
    "beep:history": "[]",
  });
  assert.equal(s.get("anthropic-key"), "sk-ant-secret");
  assert.equal(s.get("model"), "claude-opus-5-5");
  assert.equal(s.get("raw-turns"), 3);
  assert.deepEqual(permissionsOf(s), { preset: "ask", tools: { bash: "deny" }, sites: { "x.com": "allow" }, capPerHour: 5, grants: ["push a/b main"] });
  assert.deepEqual(s.get("muted-rules"), ["always say hi"]);
  assert.equal(s.get("vocab"), "get hub → GitHub");
  assert.deepEqual([s.get("voice"), s.get("speed"), s.get("pause"), s.get("sounds"), s.get("sidebar")], ["bf_emma", "1.2", "1.6", "0", true]);
  // The old keys are gone; history isn't a setting and stays.
  assert.deepEqual([...store.m.keys()].sort(), ["beep:history", STORE_KEY]);
  // A second load changes nothing.
  assert.equal(new Settings(store).get("raw-turns"), 3);

  // A value that doesn't fit its type (a retired model) stays under its old key instead of being dropped.
  const old = device({ "beep:model": "claude-2", "beep:sidebar": "" });
  assert.equal(old.s.get("model"), "claude-sonnet-5-5");
  assert.equal(old.store.getItem("beep:model"), "claude-2");
  assert.equal(old.s.get("sidebar"), false);
  assert.equal(old.store.getItem("beep:sidebar"), null);
});

test("two devices sync through settings.json, newest change wins per setting, keys never go", () => {
  let repo: string | null = null;
  const push = (d: ReturnType<typeof device>) => {
    const out = d.s.outgoing();
    if (out) (repo = out), d.s.sent(out);
  };
  const desk = device();
  const phone = device();
  desk.s.set("anthropic-key", "sk-ant-desk");
  desk.s.set("model", "claude-opus-5-5");
  desk.s.set("voice", "bm_george"); // this device by default
  push(desk);
  const doc: Doc = JSON.parse(repo!);
  assert.deepEqual(Object.keys(doc.settings), ["model"]);
  assert.doesNotMatch(repo!, /sk-ant/);

  // The phone takes the newer model, and tells whoever listens.
  const heard: string[] = [];
  phone.s.onChange((n, origin) => heard.push(`${n}:${origin}`));
  phone.clock.t = 2000;
  phone.s.set("vocab", "tilda → Tilde");
  assert.deepEqual(phone.s.merge(repo!), ["model"]);
  assert.equal(phone.s.get("model"), "claude-opus-5-5");
  assert.equal(phone.s.get("voice"), "af_heart");
  assert.deepEqual(heard, ["vocab:here", "model:sync"]);
  push(phone);
  assert.deepEqual(Object.keys(JSON.parse(repo!).settings).sort(), ["model", "vocab"]);

  // An older change on the desk loses to the phone's newer one; a newer one wins.
  desk.clock.t = 1500;
  desk.s.set("vocab", "older");
  desk.s.merge(repo!);
  assert.equal(desk.s.get("vocab"), "tilda → Tilde");
  desk.clock.t = 3000;
  desk.s.reset("model"); // a reset syncs too
  push(desk);
  phone.s.merge(repo!);
  assert.equal(phone.s.get("model"), "claude-sonnet-5-5");
  assert.equal(phone.s.isSet("model"), false);
  // Nothing new: nothing to send.
  assert.equal(desk.s.outgoing(), null);

  // Settings this version doesn't know carry through untouched.
  const withNew = JSON.parse(repo!);
  withNew.settings["from-the-future"] = { value: 1, changed: new Date(5000).toISOString() };
  desk.s.merge(JSON.stringify(withNew));
  desk.clock.t = 6000;
  desk.s.set("raw-turns", 2);
  assert.ok(JSON.parse(desk.s.outgoing()!).settings["from-the-future"]);

  // A value this version can't take is skipped, not applied.
  const bad = JSON.parse(repo!);
  bad.settings["raw-turns"] = { value: 999, changed: new Date(9000).toISOString() };
  phone.s.merge(JSON.stringify(bad));
  assert.equal(phone.s.get("raw-turns"), PROFILES.claude.rawTurns);
});

test("values moved from an older version keep their own on a tie, so the first sync changes nothing here", () => {
  const a = device({ "beep:model": "claude-opus-5-5", "beep:permissions": JSON.stringify({ preset: "auto" }) });
  const b = device({ "beep:model": "claude-haiku-5-5", "beep:permissions": JSON.stringify({ preset: "ask" }) });
  const text = a.s.outgoing()!;
  a.s.sent(text);
  assert.deepEqual(b.s.merge(text), []);
  assert.equal(b.s.get("preset"), "ask");
  // And b's file keeps a's entries instead of writing over them.
  assert.equal(JSON.parse(b.s.outgoing() ?? text).settings.model.value, "claude-opus-5-5");
});

test("a setting kept to this device neither goes up nor comes down; secrets can't be made to sync", () => {
  const desk = device();
  const phone = device();
  desk.s.set("model", "claude-opus-5-5");
  const repo = desk.s.outgoing()!;
  desk.s.sent(repo);

  phone.s.setDevice("model", true);
  assert.equal(phone.s.syncs("model"), false);
  assert.equal(phone.s.overridden("model"), true);
  assert.deepEqual(phone.s.merge(repo), []);
  assert.equal(phone.s.get("model"), "claude-sonnet-5-5");
  phone.clock.t = 9000;
  phone.s.set("model", "claude-haiku-5-5");
  // The desk's model stays in the file; the phone's own doesn't replace it.
  assert.equal(JSON.parse(phone.s.outgoing() ?? repo).settings.model.value, "claude-opus-5-5");

  // A device setting can be made to sync, and then it goes up.
  phone.s.setDevice("voice", false);
  phone.s.set("voice", "bf_emma");
  assert.equal(JSON.parse(phone.s.outgoing()!).settings.voice.value, "bf_emma");
  // Back to its default: the override is gone.
  phone.s.setDevice("voice", true);
  assert.equal(phone.s.overridden("voice"), false);

  assert.throws(() => phone.s.setDevice("anthropic-key", false), /never leaves this device/);
  assert.equal(phone.s.syncs("anthropic-key"), false);
});

test("beep config lists, gets, sets, resets and moves settings, and never prints a key", async () => {
  const { s } = device();
  s.set("anthropic-key", "sk-ant-very-secret");
  const run = (line: string) => runConfig(line.split(" "), s);

  const ls = (await run("ls")).stdout;
  assert.match(ls, /^NAME +VALUE +WHERE\n/);
  assert.match(ls, /anthropic-key +\(set, hidden\) +this device \(secret\)/);
  assert.match(ls, /model +claude-sonnet-5-5 \(default\) +synced/);
  assert.match(ls, /voice +af_heart \(default\) +this device/);
  assert.doesNotMatch(ls, /very-secret/);
  assert.equal((await run("get anthropic-key")).stdout, "(set, hidden)\n");

  assert.deepEqual(await run("set model claude-opus-5-5"), { stdout: "model: claude-opus-5-5, synced\n", stderr: "", exitCode: 0 });
  assert.equal(s.get("model"), "claude-opus-5-5");
  assert.equal((await run("get model")).stdout, "claude-opus-5-5\n");
  assert.match((await run("set model gpt-9")).stderr, /model: must be one of claude-sonnet-5-5, claude-opus-5-5, claude-haiku-5-5/);
  assert.match((await run("set raw-turns lots")).stderr, /must be a number/);
  assert.match((await run(`set raw-turns ${PROFILES.claude.rawTurns + 1}`)).stderr, /at most/);
  assert.equal((await run("set raw-turns 2")).exitCode, 0);
  assert.equal(s.get("raw-turns"), 2);
  assert.equal((await run("set sidebar on")).exitCode, 0);
  assert.equal(s.get("sidebar"), true);
  // Text takes the rest of the line, with \n for new lines.
  assert.equal((await runConfig(["set", "vocab", "get hub → GitHub\\nnpn → npm"], s)).exitCode, 0);
  assert.equal(s.get("vocab"), "get hub → GitHub\nnpn → npm");
  assert.equal((await run("get vocab")).stdout, "get hub → GitHub\nnpn → npm\n");
  assert.match((await run("set muted-rules not-json")).stderr, /give it as JSON/);
  assert.equal((await runConfig(["set", "muted-rules", '["a", "b"]'], s)).exitCode, 0);
  assert.deepEqual(s.get("muted-rules"), ["a", "b"]);
  // One entry of a map, tightening, needs no ask.
  assert.equal((await run("set tool-rules.bash ask")).stdout, "tool-rules.bash: ask, synced\n");
  assert.match((await run("set tool-rules.bash maybe")).stderr, /bash must be one of allow, ask, deny/);
  assert.equal((await run("get tool-rules")).stdout, '{"bash":"ask"}\n');

  assert.equal((await run("reset model")).stdout, "model: claude-sonnet-5-5 (default), synced\n");
  assert.equal((await run("device model on")).stdout, "model: this device (your choice)\n");
  assert.equal(s.syncs("model"), false);
  assert.match((await run("device anthropic-key off")).stderr, /never leaves this device/);
  assert.match((await run("set anthropic-key sk-ant-other")).stderr, /paste it in Settings/);
  assert.equal(s.get("anthropic-key"), "sk-ant-very-secret");
  assert.match((await run("get nope")).stderr, /No setting named nope/);
  assert.equal((await run("frob model")).exitCode, 2);
  assert.match((await runConfig([], s)).stdout, /beep config ls +every setting/);
});

test("loosening permissions or raising the cap asks first; tightening and other settings don't", async () => {
  const { s } = device();
  const asks: string[] = [];
  const say = (answer: boolean) => async (a: { label: string; detail: string }) => (asks.push(`${a.label} ${a.detail}`), answer);
  const run = (line: string, answer?: boolean) => runConfig(line.split(" "), s, answer === undefined ? undefined : say(answer));

  // No one to ask (the evals, say): refused.
  assert.match((await run("set preset auto")).stderr, /Not changed: this switches to "Do whatever \(never ask\)", which needs the user's OK/);
  assert.match((await run("set preset auto", false)).stderr, /the user said no/);
  assert.equal(s.get("preset"), "risky");
  assert.equal((await run("set preset auto", true)).exitCode, 0);
  assert.equal(s.get("preset"), "auto");
  assert.match(asks[0]!, /^Change preset to auto\? This switches to "Do whatever \(never ask\)"\.$/);

  asks.length = 0;
  for (const line of ["set preset ask", "set spend-cap 1", "set site-rules.x.com deny", "set tool-rules.web_fetch deny", "set model claude-haiku-5-5", "set vocab a → b"]) assert.equal((await run(line, false)).exitCode, 0, line);
  assert.deepEqual(asks, []);

  for (const line of ["set spend-cap 50", "reset spend-cap", "set preset risky", "set tool-rules.bash allow", "reset tool-rules.web_fetch"]) {
    asks.length = 0;
    const r = await run(line, false);
    assert.equal(asks.length, 1, line);
    assert.match(r.stderr, /the user said no/, line);
  }
  assert.equal(s.get("spend-cap"), 1);
  asks.length = 0;
  assert.match((await runConfig(["set", "github-grants", '["push a/b main"]'], s, say(false))).stderr, /always allows push a\/b main/);
  assert.equal(asks.length, 1);
});

test("loosens() reads the permissions the way decide() does", () => {
  const base = { ...P.DEFAULT_PERMISSIONS, tools: {}, sites: {}, grants: [] };
  assert.equal(P.loosens(base, { ...base, preset: "ask" }), null);
  assert.match(P.loosens(base, { ...base, capPerHour: 3 })!, /spending cap/);
  assert.match(P.loosens(base, { ...base, tools: { github_write: "allow" } })!, /Push to GitHub/);
  // A tool already allowed under the preset, set to allow, loosens nothing... except risky commands.
  assert.match(P.loosens(base, { ...base, tools: { bash: "allow" } })!, /Shell/);
  assert.equal(P.loosens(base, { ...base, tools: { search_history: "allow" } }), null);
  assert.equal(P.loosens(base, { ...base, sites: { "a.com": "ask" } }), null);
  assert.match(P.loosens({ ...base, sites: { "a.com": "deny" } }, { ...base, sites: { "a.com": "ask" } })!, /reading a\.com/);
  assert.match(P.loosens(base, { ...base, grants: ["merge a/b"] })!, /always allows merge a\/b/);
});

test("the shell's beep config changes the page's settings, and its loosening asks go to the user", async () => {
  const { s } = device();
  const asked: unknown[] = [];
  const ctx: ToolContext = { history: [], profile: PROFILES.claude, disk: tempDisk(), store: memStore(), settings: s, approveSetting: async (a) => (asked.push(a), true) };
  const bash = (command: string) => runTool("bash", { command }, ctx);
  assert.equal((await bash("beep config set model claude-opus-5-5")).output, "model: claude-opus-5-5, synced\n");
  assert.equal(s.get("model"), "claude-opus-5-5");
  assert.equal((await bash("beep config set vocab -h → huh")).output, "vocab: \"-h → huh\", synced\n");
  assert.match((await bash("beep config ls | grep anthropic")).output, /\(not set\)/);
  await bash("beep config set preset auto");
  assert.equal(asked.length, 1);
  assert.equal(s.get("preset"), "auto");
  assert.match((await bash("man beep-config")).output, /beep config device <name> on\|off[\s\S]*spend-cap/);
  assert.match((await bash("beep --help")).output, /beep config ls/);
});

test("a pull reads settings.json when it changed, and a sync of settings alone says so", async () => {
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  const doc = { app: "beep", v: 1, settings: { model: { value: "claude-haiku-5-5", changed: new Date(5000).toISOString() } } };
  let head = "c1";
  const calls: { url: string; body?: { message?: string } }[] = [];
  const fetch = (async (url: string, init: RequestInit = {}) => {
    const p = url.replace("https://api.github.com", "");
    calls.push({ url: p, body: init.body ? JSON.parse(String(init.body)) : undefined });
    if (p === "/repos/KealJones/chats/git/ref/heads/main") return json({ object: { sha: head } });
    if (p.startsWith("/repos/KealJones/chats/git/trees/c")) return json({ tree: [{ path: FILE, type: "blob", sha: "sj1" }] });
    if (p === "/repos/KealJones/chats/git/blobs/sj1") return json({ content: Buffer.from(JSON.stringify(doc)).toString("base64") });
    if (p === "/repos/KealJones/chats/git/commits/c2") return json({ tree: { sha: "t1" } });
    if (p === "/repos/KealJones/chats/git/blobs") return json({ sha: "b1" }, 201);
    if (p === "/repos/KealJones/chats/git/trees") return json({ sha: "t2" }, 201);
    if (p === "/repos/KealJones/chats/git/commits") return json({ sha: "c3" }, 201);
    if (p === "/repos/KealJones/chats/git/refs/heads/main") return json({});
    return json({ message: `unexpected ${p}` }, 500);
  }) as typeof globalThis.fetch;
  const env = { store: memStore(), fetch };
  env.store.setItem(GH.AUTH_KEY, JSON.stringify({ access_token: "tok" }));
  env.store.setItem(GH.REPO_KEY, JSON.stringify({ owner: "KealJones", name: "chats", branch: "main" }));
  const { s } = device();
  const take = { [FILE]: (j: unknown) => void s.merge(j) };
  await GH.pull(env, [], {}, () => true, undefined, take);
  assert.equal(s.get("model"), "claude-haiku-5-5");
  // A new commit that didn't touch settings.json doesn't fetch it again.
  head = "c2";
  calls.length = 0;
  await GH.pull(env, [], {}, () => true, undefined, take);
  assert.ok(!calls.some((c) => c.url.endsWith("/blobs/sj1")));

  s.set("vocab", "x → y");
  const out = s.outgoing()!;
  await GH.sync(env, [], {}, new Date(), { [FILE]: Buffer.from(out).toString("base64") });
  assert.equal(calls.find((c) => c.url.endsWith("/git/commits") && c.body?.message)!.body!.message, "Update settings.json");
});

test("provider, profile, review, topic and welcome settings move in; provider keys stay hidden; a base URL change asks", async () => {
  const { PRESETS } = await import("../src/presets.ts");
  assert.deepEqual(Object.keys(PROVIDERS), PRESETS.map((p) => p.id));
  const { store, s } = device({
    "beep:provider": "groq", "beep:key:groq": "gsk_secret", "beep:base:custom": "https://my.server/v1", "beep:model:groq": "llama-3.1-8b-instant",
    "beep:profile": "small-local", "beep:review": "on", "beep:topic-quiet": "3", "beep:welcome-hours": "0",
  });
  assert.deepEqual([s.get("provider"), s.get(providerSetting("groq", "key")), s.get("base-url:custom"), s.get("model:groq"), s.get("profile"), s.get("review"), s.get("topic-quiet"), s.get("welcome-hours")],
    ["groq", "gsk_secret", "https://my.server/v1", "llama-3.1-8b-instant", "small-local", true, 3, 0]);
  assert.deepEqual([providerSetting("anthropic", "key"), providerSetting("anthropic", "model"), providerSetting("groq", "base")], ["anthropic-key", "model", "base-url:groq"]);
  assert.deepEqual([...store.m.keys()], [STORE_KEY]);
  const ls = (await runConfig(["ls"], s)).stdout;
  assert.match(ls, /key:groq +\(set, hidden\) +this device \(secret\)/);
  assert.doesNotMatch(ls, /gsk_secret/);
  assert.ok(!JSON.stringify(JSON.parse(s.outgoing()!)).includes("gsk_secret"));
  assert.match((await runConfig(["set", "key:groq", "gsk_other"], s)).stderr, /paste it in Settings/);
  // A base URL is where the key goes, so moving it asks every time, and nothing asks for other provider settings.
  assert.match((await runConfig(["set", "base-url:groq", "https://evil.example/v1"], s)).stderr, /sends that provider's key to the new address/);
  const asks: string[] = [];
  assert.equal((await runConfig(["set", "base-url:groq", "https://evil.example/v1"], s, async (a) => (asks.push(a.label), false))).exitCode, 1);
  assert.equal(s.get("base-url:groq"), "");
  assert.equal((await runConfig(["set", "provider", "gemini"], s, async (a) => (asks.push(a.label), false))).exitCode, 0);
  assert.equal(asks.length, 1);
});
