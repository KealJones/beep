import { test } from "node:test";
import assert from "node:assert/strict";
import {
  FileIndex,
  JOBS_PREFETCH_ID,
  messagePrompt,
  messagePromptAsync,
  newTurn,
  PACKAGE_TOOL,
  PACKAGES_PREFETCH_ID,
  packageInfo,
  packagesToCheck,
  PROFILES,
  projectOf,
  resolveName,
  sessionsOf,
  toolDefs,
  validNpmName,
  type PackageCache,
} from "../src/index.ts";

// A bag-of-words stand-in for the static embedder: sentences that share words sit close. The real one is checked
// against the gate in evals/test/packages-gate.test.ts.
const embed = (text: string) => {
  const v = new Float32Array(64);
  for (const w of text.toLowerCase().match(/[a-z0-9']+/g) ?? []) {
    let h = 0;
    for (const ch of w) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
    v[h % 64]! += 1;
  }
  const n = Math.hypot(...v) || 1;
  return v.map((x) => x / n);
};

const json = (o: unknown) => JSON.stringify(o, null, 2);
const files = (extra: Record<string, string> = {}) =>
  new FileIndex(
    Object.entries({
      "/repos/app/package.json": json({
        name: "app",
        private: true,
        workspaces: ["packages/*"],
        dependencies: { "@minishlab/model2vec": "^0.6.0", vite: "^5.0.0", typescript: "~5.9.0", "isomorphic-git": "^1.0.0" },
        devDependencies: { "@acme/secret-sdk": "^2.0.0", "local-thing": "file:../local-thing", "forked-lib": "github:someone/forked-lib", linked: "link:../linked" },
      }),
      "/repos/app/packages/core/package.json": json({ name: "@app/core", private: true, dependencies: { "@app/shared": "workspace:*", stemmer: "2.0.1", leftish: "^1.0.0" } }),
      "/repos/app/packages/shared/package.json": json({ name: "@app/shared", private: true }),
      "/repos/app/.npmrc": "@acme:registry=https://npm.acme.internal/\n",
      ...extra,
    }).map(([path, text]) => ({ path, text })),
  );

const lockfile = json({
  lockfileVersion: 3,
  packages: {
    "": { name: "app" },
    "node_modules/@minishlab/model2vec": { version: "0.6.0", resolved: "https://registry.npmjs.org/@minishlab/model2vec/-/model2vec-0.6.0.tgz" },
    "node_modules/vite": { version: "5.4.1", resolved: "https://registry.npmjs.org/vite/-/vite-5.4.1.tgz" },
    "node_modules/typescript": { version: "5.9.3", resolved: "https://registry.npmjs.org/typescript/-/typescript-5.9.3.tgz" },
    "node_modules/isomorphic-git": { version: "1.27.1", resolved: "https://registry.npmjs.org/isomorphic-git/-/isomorphic-git-1.27.1.tgz" },
    "packages/core/node_modules/stemmer": { version: "2.0.1", resolved: "https://registry.npmjs.org/stemmer/-/stemmer-2.0.1.tgz" },
    "node_modules/leftish": { version: "1.2.0", resolved: "https://artifactory.example.com/api/npm/leftish-1.2.0.tgz" },
  },
});
const fsOf = (disk: Record<string, string>) => ({
  readFile: async (p: string) => {
    if (p in disk) return disk[p]!;
    throw Object.assign(new Error(`ENOENT: ${p}`), { code: "ENOENT" });
  },
});
const disk = fsOf({ "/repos/app/package-lock.json": lockfile });

/** A registry that knows a few packages, and records every URL asked for. */
function registry(known: Record<string, { version: string; ms?: number }> = { "@minishlab/model2vec": { version: "0.7.2", ms: Date.UTC(2026, 10, 30, 12) }, vite: { version: "8.4.2", ms: Date.UTC(2026, 11, 8) }, typescript: { version: "7.0.2", ms: Date.UTC(2026, 6, 8) }, "isomorphic-git": { version: "1.45.10" }, stemmer: { version: "2.0.1", ms: Date.UTC(2022, 0, 1) } }) {
  const asked: string[] = [];
  const fake = (async (url: string) => {
    asked.push(url);
    const name = decodeURIComponent(url.replace("https://registry.npmjs.org/", "").replace(/\/latest$/, ""));
    const hit = known[name];
    if (!hit) return new Response(JSON.stringify({ error: "Not found" }), { status: 404 });
    const tmp = hit.ms ? { _npmOperationalInternal: { tmp: `tmp/${name.replace("/", "-")}_${hit.version}_${hit.ms}_0.123` } } : {};
    return new Response(JSON.stringify({ name, version: hit.version, ...tmp }), { status: 200 });
  }) as typeof globalThis.fetch;
  return { fetch: fake, asked };
}

const project = projectOf(files())!;
const ctx = (fetch: typeof globalThis.fetch, more: object = {}) => ({ project, fs: disk, fetch, cache: new Map() as PackageCache, ...more });

test("names resolve to dependencies: exact, a scope's last part, case and spaces, typos, and loose matches", () => {
  assert.deepEqual(resolveName("vite", project), { said: "vite", dep: "vite", how: "exact" });
  assert.deepEqual(resolveName("model2vec", project), { said: "model2vec", dep: "@minishlab/model2vec", how: "exact" });
  assert.deepEqual(resolveName("Model 2 Vec", project), { said: "Model 2 Vec", dep: "@minishlab/model2vec", how: "exact" });
  assert.deepEqual(resolveName("Isomorphic Git", project), { said: "Isomorphic Git", dep: "isomorphic-git", how: "exact" });
  assert.deepEqual(resolveName("TypeScript!", project), { said: "TypeScript!", dep: "typescript", how: "exact" });
  assert.deepEqual(resolveName("viiiite", project), { said: "viiiite", dep: "vite", how: "exact" });
  assert.deepEqual(resolveName("typscript", project), { said: "typscript", dep: "typescript", how: "typo" });
  assert.deepEqual(resolveName("tpyescript", project), { said: "tpyescript", dep: "typescript", how: "typo" });
  assert.deepEqual(resolveName("isomorphc-git", project), { said: "isomorphc-git", dep: "isomorphic-git", how: "typo" });
  // Too far to trust alone: both get looked up.
  assert.deepEqual(resolveName("mdl2vc", project), { said: "mdl2vc", dep: "@minishlab/model2vec", how: "loose" });
  // Short names have to be exact, and plain words near one aren't taken for it.
  assert.deepEqual(resolveName("vote", project), { said: "vote" });
  assert.deepEqual(resolveName("bite", project), { said: "bite" });
  assert.deepEqual(resolveName("banana", project), { said: "banana" });
  // Far from everything, even a long name with room for a third of its letters to differ.
  const long = projectOf(new FileIndex([{ path: "/p/package.json", text: json({ dependencies: { "really-long-package-name": "^4.0.0" } }) }]))!;
  assert.deepEqual(resolveName("totally-other-thing-x", long), { said: "totally-other-thing-x" });
  assert.ok(validNpmName("@minishlab/model2vec") && validNpmName("mdl2vc") && !validNpmName("Model 2 Vec") && !validNpmName("a/b"));
});

test("the gate needs both halves: a sentence about versions, and a dependency named in it", () => {
  assert.deepEqual(packagesToCheck("is there a newer version of vite", project, embed), ["vite"]);
  assert.deepEqual(packagesToCheck("ok cool. should we upgrade model 2 vec", project, embed), ["model 2 vec"]);
  assert.deepEqual(packagesToCheck("how do I use vite", project, embed), [], "names a dependency, not about versions");
  assert.deepEqual(packagesToCheck("is there a newer version of it", project, embed), [], "about versions, names nothing");
  assert.deepEqual(packagesToCheck("is there a newer version of vite", project, undefined), [], "no embedder, no lookup");
  assert.deepEqual(packagesToCheck("is there a newer version of vite", undefined, embed), [], "no files, no lookup");
});

test("the tool's lines: latest with its day, the version in use from the lockfile, and the knowledge line", async () => {
  const { fetch, asked } = registry();
  const text = await packageInfo(["model2vec", "typscript"], ctx(fetch, { cutoff: "2026-06" }));
  assert.equal(
    text,
    [
      "@minishlab/model2vec: latest 0.7.2 (published 2026-11-30, after your training cutoff); this project uses 0.6.0 (/repos/app/package-lock.json).",
      "typescript: latest 7.0.2 (published 2026-07-08, after your training cutoff); this project uses 5.9.3 (/repos/app/package-lock.json).",
      "Your training data runs to about 2026-06, so anything released since is news to you: go by these lines, not memory.",
    ].join("\n"),
  );
  assert.deepEqual(asked, ["https://registry.npmjs.org/@minishlab%2fmodel2vec/latest", "https://registry.npmjs.org/typescript/latest"]);
});

test("versions in use: a workspace's lockfile entry, the package.json range with no lockfile, and yarn and pnpm lockfiles", async () => {
  const { fetch } = registry();
  assert.match(await packageInfo(["stemmer"], ctx(fetch)), /^stemmer: latest 2\.0\.1 \(published 2022-01-01\); this project uses 2\.0\.1 \(\/repos\/app\/package-lock\.json\)\.$/m);
  assert.match(await packageInfo(["vite"], ctx(fetch, { fs: fsOf({}) })), /^vite: latest 8\.4\.2 \(published 2026-12-08\); this project uses \^5\.0\.0 \(\/repos\/app\/package\.json\)\.$/m);
  const yarn = `# yarn lockfile v1\n\n"vite@^5.0.0":\n  version "5.2.0"\n  resolved "https://registry.yarnpkg.com/vite/-/vite-5.2.0.tgz#abc"\n  integrity sha512-x\n`;
  assert.match(await packageInfo(["vite"], ctx(fetch, { fs: fsOf({ "/repos/app/yarn.lock": yarn }) })), /uses 5\.2\.0 \(\/repos\/app\/yarn\.lock\)/);
  const pnpm = `lockfileVersion: '9.0'\n\nimporters:\n\n  .:\n    dependencies:\n      vite:\n        specifier: ^5.0.0\n        version: 5.3.3(@types/node@22.0.0)\n`;
  assert.match(await packageInfo(["vite"], ctx(fetch, { fs: fsOf({ "/repos/app/pnpm-lock.yaml": pnpm }) })), /uses 5\.3\.3 \(\/repos\/app\/pnpm-lock\.yaml\)/);
  // With no cutoff the knowledge line says the registry is newer than training, without a date.
  assert.match(await packageInfo(["vite"], ctx(fetch)), /\nThese come from the npm registry just now/);
});

test("private packages never reach the public registry", async () => {
  const { fetch, asked } = registry();
  const text = await packageInfo(["@acme/secret-sdk", "local-thing", "forked-lib", "linked", "@app/shared", "@app/core", "leftish", "@acme/other"], ctx(fetch));
  assert.deepEqual(asked, [], "nothing private was asked for");
  assert.equal(
    text.split("\n").slice(0, -1).join("\n"),
    [
      "@acme/secret-sdk: from a private registry (.npmrc), so not looked up on npm; this project uses ^2.0.0 (/repos/app/package.json).",
      "local-thing: a local package (file:), so not looked up on npm; this project uses file:../local-thing (/repos/app/package.json).",
      "forked-lib: installed from git or a URL, so not looked up on npm; this project uses github:someone/forked-lib (/repos/app/package.json).",
      "linked: a local package (link:), so not looked up on npm; this project uses link:../linked (/repos/app/package.json).",
      "@app/shared: a private package in these files, so not looked up on npm; this project uses workspace:* (/repos/app/packages/core/package.json).",
      "@app/core (not a dependency here): a private package in these files, so not looked up on npm.",
      "leftish: from a private registry (lockfile), so not looked up on npm; this project uses 1.2.0 (/repos/app/package-lock.json).",
      "@acme/other (not a dependency here): from a private registry (.npmrc), so not looked up on npm.",
    ].join("\n"),
  );
  // A default registry that isn't npm's holds back everything, and /home/.npmrc counts for every project.
  const mirrored = projectOf(files({ "/home/.npmrc": "registry=https://npm.corp.example/\n" }))!;
  const other = registry();
  assert.match(await packageInfo(["vite"], { ...ctx(other.fetch), project: mirrored }), /^vite: from a private registry \(\.npmrc\), so not looked up/);
  assert.deepEqual(other.asked, []);
});

test("a match too far to trust looks up the name as typed and the closest dependency, each labeled", async () => {
  const { fetch, asked } = registry({ mdl2vc: { version: "1.0.0" }, "@minishlab/model2vec": { version: "0.7.2" } });
  const text = await packageInfo(["mdl2vc"], ctx(fetch));
  assert.deepEqual(text.split("\n").slice(0, 2), ['"mdl2vc" as typed: latest 1.0.0.', '@minishlab/model2vec (the closest dependency to "mdl2vc"): latest 0.7.2; this project uses 0.6.0 (/repos/app/package-lock.json).']);
  assert.deepEqual(asked.sort(), ["https://registry.npmjs.org/@minishlab%2fmodel2vec/latest", "https://registry.npmjs.org/mdl2vc/latest"]);
  // Not on npm, and not a valid name: said plainly, nothing thrown.
  assert.match(await packageInfo(["zzz-nope"], ctx(registry({}).fetch)), /^zzz-nope \(not a dependency here\): not on npm\.$/m);
  assert.match(await packageInfo(["Not A Name!"], ctx(registry({}).fetch)), /^Not A Name! \(not a dependency here\): not a valid npm package name, so not looked up on npm\.$/m);
});

test("a timeout, a network error or a bad answer is a line saying the lookup failed; it never throws or hangs", async () => {
  const hang = ((_url: string, init?: RequestInit) =>
    new Promise((_, reject) => init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError"))))) as typeof fetch;
  const started = performance.now();
  const slow = await packageInfo(["vite"], ctx(hang, { timeoutMs: 50 }));
  assert.ok(performance.now() - started < 1000);
  assert.match(slow, /^vite: the npm lookup failed \(timed out\), so check before going by memory; this project uses 5\.4\.1/);
  // A fetch that ignores the abort still can't hold the turn past the deadline.
  const deaf = (() => new Promise(() => {})) as typeof fetch;
  assert.match(await packageInfo(["vite"], ctx(deaf, { timeoutMs: 50 })), /failed \(timed out\)/);
  const offline = (async () => {
    throw new TypeError("fetch failed");
  }) as typeof fetch;
  assert.match(await packageInfo(["vite"], ctx(offline)), /^vite: the npm lookup failed \(couldn't reach the registry\)/);
  const broken = (async () => new Response("oops", { status: 503 })) as typeof fetch;
  assert.match(await packageInfo(["vite"], ctx(broken)), /^vite: the npm lookup failed \(the registry answered 503\)/);
  const garbage = (async () => new Response("<html>", { status: 200 })) as typeof fetch;
  assert.match(await packageInfo(["vite"], ctx(garbage)), /^vite: the npm lookup failed/);
  // A lockfile read that runs out the clock never goes on to the registry: its private check wasn't read.
  const stuck = { readFile: () => new Promise<string>(() => {}) };
  const watched = registry();
  assert.match(await packageInfo(["vite"], ctx(watched.fetch, { fs: stuck, timeoutMs: 50 })), /^vite: the npm lookup failed \(timed out\)/);
  assert.deepEqual(watched.asked, []);
  // A lockfile read that fails is the same as no lockfile.
  const badDisk = { readFile: async () => "{not json" };
  assert.match(await packageInfo(["vite"], ctx(registry().fetch, { fs: badDisk })), /uses \^5\.0\.0 \(\/repos\/app\/package\.json\)/);
  assert.equal(await packageInfo([], ctx(offline)), "No names given: pass the packages to look up.");
});

test("answers are cached by name for a few hours; failures aren't", async () => {
  const { fetch, asked } = registry();
  let now = 1_000_000;
  const cache: PackageCache = new Map();
  const c = ctx(fetch, { cache, now: () => now });
  const first = await packageInfo(["vite"], c);
  assert.equal(await packageInfo(["vite"], c), first);
  assert.equal(asked.length, 1);
  now += 3 * 60 * 60_000;
  await packageInfo(["vite"], c);
  assert.equal(asked.length, 2, "asked again after the TTL");
  const offline = (async () => {
    throw new TypeError("fetch failed");
  }) as typeof fetch;
  await packageInfo(["typescript"], { ...c, fetch: offline });
  assert.ok(!cache.has("typescript"));
});

test("the packet's package_info call is the tool's own output, after the other calls; with nothing to look up it's messagePrompt exactly", async () => {
  const history = sessionsOf([newTurn("user", "we set up vite last week", new Date("2026-12-01T10:00:00Z")), newTurn("assistant", "Nice.", new Date("2026-12-01T10:00:05Z"))]);
  const profile = PROFILES.claude;
  const index = files();
  const { fetch, asked } = registry();
  const input = { system: "S", history, profile, embed, files: index, now: new Date("2026-12-12T10:00:00Z"), jobs: "No background jobs." };
  const cache: PackageCache = new Map();
  const r = await messagePromptAsync({ ...input, message: "is there a newer version of vite?", packages: { fs: disk, fetch, cache } });
  assert.deepEqual(r.prefetched.map((c) => c.name), ["job_status", "package_info"]);
  const call = r.prefetched.at(-1)!;
  assert.deepEqual(call.input, { names: ["vite"] });
  assert.equal(call.id, PACKAGES_PREFETCH_ID);
  // The same function answers the model's own call with the same input: identical text.
  assert.equal(await packageInfo(call.input.names, { project: projectOf(index), fs: disk, fetch, cutoff: profile.knowledgeCutoff, cache }), call.result);
  assert.match(call.result, /^vite: latest 8\.4\.2 \(published 2026-12-08, after your training cutoff\); this project uses 5\.4\.1/);
  // A real tool call after the message, with its result, and in what's shown and counted.
  const [use, result] = r.prompt.prefetch as { content: { type: string; id?: string; tool_use_id?: string; content?: string }[] }[];
  assert.deepEqual(use!.content.map((b) => b.id), [JOBS_PREFETCH_ID, PACKAGES_PREFETCH_ID]);
  assert.equal(result!.content.at(-1)!.content, call.result);
  assert.ok(r.sent.endsWith(`package_info returned:\n${call.result}`));
  const plain = messagePrompt({ ...input, message: "is there a newer version of vite?" });
  assert.ok(r.tokens > plain.tokens);
  assert.equal(asked.length, 1);

  // Gate off: not about versions, no files, no embedder, or no packages context. Same as messagePrompt, no request.
  const none = registry();
  for (const extra of [{ message: "how do I use vite?" }, { message: "is there a newer version of vite?", files: undefined }, { message: "is there a newer version of vite?", embed: undefined }]) {
    const a = await messagePromptAsync({ ...input, ...extra, packages: { fs: disk, fetch: none.fetch } });
    const b = messagePrompt({ ...input, ...extra });
    assert.equal(a.sent, b.sent);
    assert.deepEqual(a.prompt, b.prompt);
  }
  assert.equal((await messagePromptAsync({ ...input, message: "is there a newer version of vite?" })).sent, plain.sent);
  assert.deepEqual(none.asked, []);
});

test("package_info is offered in every entry point's tool list", () => {
  assert.ok(toolDefs("claude-sonnet-5-5").some((t) => t.name === PACKAGE_TOOL.name));
});
