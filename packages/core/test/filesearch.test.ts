import { test } from "node:test";
import assert from "node:assert/strict";
import { codeWords, estimateTokens, FileIndex, FileIndexCache, GitIgnore, inScope, listFiles, NO_FILES, PROFILES, queryMode, searchFiles, type FilesFs } from "../src/index.ts";

// A small repo on a fake disk: the code, plus everything the walk must skip.
const CLIENT = `import { sleep } from "./time.ts";

/** Calls the server again when a request fails, waiting longer each time. */
export async function sendRequest(url: string, attempts = 3): Promise<Response> {
  for (let attempt = 0; attempt < attempts; attempt++) {
    const res = await fetch(url);
    if (res.ok) return res;
    await sleep(backoffDelay(attempt));
  }
  throw new Error(\`gave up on \${url}\`);
}

export function backoffDelay(attempt: number): number {
  return 100 * 2 ** attempt;
}
`;
const ROUTES = `/** Reads the JSON body of an incoming request. */
export function parseBody(request: Request): Promise<unknown> {
  return request.json();
}

export function routeFor(path: string): string {
  return path.split("/")[1] ?? "home";
}
`;
const TOTAL = `export interface Item {
  price: number;
  qty: number;
}

// Adds up the cart and puts sales tax on top, rounded to cents.
export function cartTotal(items: Item[], taxRate: number): number {
  const sum = items.reduce((s, i) => s + i.price * i.qty, 0);
  return Math.round(sum * (1 + taxRate) * 100) / 100;
}
`;
const DISK: Record<string, string> = {
  "/home/notes.md": "todo: fix the cart tax rounding\n",
  "/repos/shop/.gitignore": "secret.env\nlogs/\n*.log\n!keep.log\n/local.ts\n",
  "/repos/shop/README.md": "# Shop\n\nA tiny shop. Payments go through Stripe.\n",
  "/repos/shop/src/net/client.ts": CLIENT,
  "/repos/shop/src/api/routes.ts": ROUTES,
  "/repos/shop/src/cart/total.ts": TOTAL,
  "/repos/shop/src/cart/local.ts": "export const kept = 'only the root local.ts is ignored';\n",
  "/repos/shop/local.ts": "export const retry = 'ignored';\n",
  "/repos/shop/keep.log": "kept on purpose\n",
  "/repos/shop/debug.log": "retry failed request\n",
  "/repos/shop/secret.env": "KEY=retry\n",
  "/repos/shop/logs/today.txt": "retry failed request\n",
  "/repos/shop/node_modules/left-pad/index.js": "// retry failed requests\nmodule.exports = () => {};\n",
  "/repos/shop/dist/bundle.js": "function sendRequest(){/* retry failed requests */}\n",
  "/repos/shop/.git/HEAD": "ref: refs/heads/main\n",
  "/repos/shop/logo.png": "\u0089PNG retry",
  "/repos/shop/package-lock.json": '{"retry": "failed requests"}\n',
  "/repos/shop/data.txt": "retry\u0000\u0000binary",
};

function fakeFs(files: Record<string, string>, times: Record<string, number> = {}): FilesFs & { reads: string[] } {
  const reads: string[] = [];
  const isDir = (p: string) => Object.keys(files).some((f) => f.startsWith(p + "/"));
  return {
    reads,
    async readdir(p) {
      const names = new Set(Object.keys(files).filter((f) => f.startsWith(p + "/")).map((f) => f.slice(p.length + 1).split("/")[0]!));
      return [...names];
    },
    async stat(p) {
      if (files[p] === undefined && !isDir(p)) throw new Error("ENOENT");
      return { isDirectory: () => files[p] === undefined, size: files[p]?.length ?? 0, mtimeMs: times[p] ?? 1 };
    },
    async readFile(p) {
      if (files[p] === undefined) throw new Error("ENOENT");
      reads.push(p);
      return files[p]!;
    },
  };
}

const claude = PROFILES.claude;
const load = () => new FileIndexCache().load(fakeFs(DISK));

test("the walk skips .git, node_modules, build output, binaries, lockfiles and .gitignored files", async () => {
  const listed = (await listFiles(fakeFs(DISK))).map((f) => f.path);
  assert.deepEqual(listed, [
    "/home/notes.md",
    "/repos/shop/.gitignore",
    "/repos/shop/README.md",
    "/repos/shop/data.txt",
    "/repos/shop/keep.log",
    "/repos/shop/src/api/routes.ts",
    "/repos/shop/src/cart/local.ts",
    "/repos/shop/src/cart/total.ts",
    "/repos/shop/src/net/client.ts",
  ]);
  // data.txt is listed but has NUL bytes, so it's read once and left out of the index.
  const index = await load();
  assert.ok(!index.paths.includes("/repos/shop/data.txt"));
  assert.equal(index.size, 8);
});

test(".gitignore: anchored and floating patterns, folders only, ! takes a file back, rules stay in their folder", () => {
  const g = new GitIgnore();
  g.add("/r", "*.log\n!keep.log\n/top.ts\nbuild/\ndocs/**/draft.md\n# comment\n");
  g.add("/r/sub", "local.txt\n");
  assert.equal(g.ignores("/r/a/b.log", false), true);
  assert.equal(g.ignores("/r/a/keep.log", false), false);
  assert.equal(g.ignores("/r/top.ts", false), true);
  assert.equal(g.ignores("/r/a/top.ts", false), false);
  assert.equal(g.ignores("/r/build", true), true);
  assert.equal(g.ignores("/r/build", false), false, "build/ is a folder rule");
  assert.equal(g.ignores("/r/docs/a/b/draft.md", false), true);
  assert.equal(g.ignores("/r/docs/draft.md", false), true);
  assert.equal(g.ignores("/r/sub/local.txt", false), true);
  assert.equal(g.ignores("/r/local.txt", false), false, "a rule only applies under its own folder");
  assert.equal(g.ignores("/other/x.log", false), false);
});

test("code words split camelCase and snake_case and keep the whole identifier", () => {
  assert.deepEqual(codeWords("fetchWithRetry"), ["fetchwithretry", "fetch", "retry"]);
  assert.deepEqual(codeWords("MAX_RETRY_COUNT"), ["max_retry_count", "max", "retry", "count"]);
  assert.deepEqual(codeWords("parseHTTPHeaders"), ["parsehttpheaders", "parse", "http", "header"]);
  assert.deepEqual(codeWords("const x = await y"), [], "keywords and one-letter names are noise");
});

test("ranked: finds a function by what it does, not only by its name", async () => {
  const index = await load();
  const out = searchFiles(index, { query: "where do we retry failed requests" }, claude);
  const first = out.split("\n").slice(0, 2).join("\n");
  assert.match(first, /^Best matches:\n\/repos\/shop\/src\/net\/client\.ts:3-11 \(function sendRequest\)$/);
  assert.match(out, /  3: \/\*\* Calls the server again when a request fails/);
  assert.doesNotMatch(out, /node_modules|dist|debug\.log|logs\/|secret|package-lock|\/repos\/shop\/local\.ts/);
  assert.match(searchFiles(index, { query: "how is sales tax added to the cart" }, claude), /^Best matches:\n\/repos\/shop\/src\/cart\/total\.ts:6-10 \(function cartTotal\)/);
});

test("ranked: definitions named in the query come first, from the symbol lookup, and aren't repeated below", async () => {
  const index = await load();
  const out = searchFiles(index, { query: "why is backoffDelay doubling" }, claude);
  assert.match(out, /^Definitions:\n\/repos\/shop\/src\/net\/client\.ts:13 \(function backoffDelay, lines 13-15\):\n```ts\nexport function backoffDelay\(attempt: number\): number \{\n```/);
  assert.doesNotMatch(out.slice(out.indexOf("```", out.indexOf("```") + 3)), /client\.ts:13-15/);
  // Its caller still comes up as a match, since it uses the name.
  assert.match(out, /Other matches:\n\/repos\/shop\/src\/net\/client\.ts:3-11 \(function sendRequest\)\n  8: await sleep\(backoffDelay\(attempt\)\);$/);
});

test("exact and regex: grep-like lines for quoted text, /regex/ and queries that look like code or a pattern", async () => {
  const index = await load();
  assert.equal(
    searchFiles(index, { query: "/backoff\\w+\\(/" }, claude),
    "2 matching lines for /backoff\\w+\\(/ in 1 file:\n/repos/shop/src/net/client.ts:8: await sleep(backoffDelay(attempt));\n/repos/shop/src/net/client.ts:13: export function backoffDelay(attempt: number): number {",
  );
  assert.equal(searchFiles(index, { query: '"gave up"' }, claude), '1 matching line for "gave up" in 1 file:\n/repos/shop/src/net/client.ts:10: throw new Error(`gave up on ${url}`);');
  assert.match(searchFiles(index, { query: "attempt < attempts" }, claude), /^1 matching line for "attempt < attempts"/);
  assert.match(searchFiles(index, { query: "sleep\\(" }, claude), /^1 matching line for \/sleep\\\(\/ in 1 file:\n\/repos\/shop\/src\/net\/client\.ts:8: /);
  // Smart case: a capital makes it case-sensitive.
  assert.match(searchFiles(index, { query: "/stripe/" }, claude), /README\.md:3/);
  assert.match(searchFiles(index, { query: "/STRIPE/" }, claude), /^No line matches \/STRIPE\/\. Best matches by content instead:/);
  // No line matches: the ranked search runs, so a misread query still finds something.
  assert.match(searchFiles(index, { query: "fix sendRequest()" }, claude), /^No line matches "fix sendRequest\(\)"\.[\s\S]*Definitions:\n\/repos\/shop\/src\/net\/client\.ts:4/);
  assert.match(searchFiles(index, { query: "/(/" }, claude), /^That regex doesn't parse/);
  // Plain sentences stay ranked even with a bracket or a question mark in them.
  assert.equal(queryMode("why does sendRequest() give up?").kind, "ranked");
  assert.equal(queryMode("retry").kind, "ranked");
});

test("path and glob narrow the search", async () => {
  const index = await load();
  assert.match(searchFiles(index, { query: "stripe", glob: "*.md" }, claude), /README\.md/);
  assert.equal(searchFiles(index, { query: "cart tax", path: "/home" }, claude).match(/^\/\S+/gm)?.join(), "/home/notes.md:1-1");
  assert.doesNotMatch(searchFiles(index, { query: "cart tax", path: "src/cart" }, claude), /notes\.md/);
  assert.equal(searchFiles(index, { query: "cart", glob: "*.py" }, claude), "No files matching *.py.");
  assert.ok(inScope("/repos/a/src/x.tsx", "/repos/a", "src/**/*.{ts,tsx}"));
  assert.ok(inScope("/repos/a/src/deep/x.ts", undefined, "**/*.ts"));
  assert.ok(!inScope("/repos/ab/x.ts", "/repos/a"));
  assert.ok(!inScope("/repos/a/x.ts", undefined, "src/*.ts"));
});

test("results stay inside the profile's budget, and say how much was left out", async () => {
  const many: Record<string, string> = {};
  for (let i = 0; i < 40; i++) many[`/home/f${String(i).padStart(2, "0")}.ts`] = `export const value${i} = "retry the failed request number ${i}";\n`.repeat(5);
  const index = await new FileIndexCache().load(fakeFs(many));
  const small = { ...PROFILES.smallLocal };
  const grep = searchFiles(index, { query: '"retry the failed"' }, small);
  assert.match(grep, /^200 matching lines for "retry the failed" in 40 files:/);
  assert.match(grep, /\n\(\d+ more; narrow it with path or glob\)$/);
  assert.ok(estimateTokens(grep) <= small.fileSearchTokens, `${estimateTokens(grep)} tokens`);
  const ranked = searchFiles(index, { query: "retry failed request" }, { ...small, fileResults: 40 });
  assert.match(ranked, /\(\d+ more over the size limit/);
  assert.ok(estimateTokens(ranked) <= small.fileSearchTokens, `${estimateTokens(ranked)} tokens`);
  assert.ok(searchFiles(index, { query: "retry failed request" }, small).split("\n").filter((l) => l.startsWith("/home")).length <= small.fileResults);
});

test("no files, no query, no match", async () => {
  assert.equal(searchFiles(undefined, { query: "anything" }, claude), NO_FILES);
  assert.equal(searchFiles(new FileIndex([]), { query: "anything" }, claude), NO_FILES);
  const index = await load();
  assert.equal(searchFiles(index, { query: "zebra" }, claude), "No matches.");
  assert.match(searchFiles(index, { query: "  " }, claude), /^Give a query/);
});

test("the cache keeps the index until a file changes, and rereads only that file", async () => {
  const files = { ...DISK };
  const times: Record<string, number> = {};
  const fs = fakeFs(files, times);
  const cache = new FileIndexCache();
  const first = await cache.load(fs);
  const query = { query: "where do we retry failed requests" };
  const before = searchFiles(first, query, claude);
  fs.reads.length = 0;
  assert.equal(await cache.load(fs), first, "nothing changed: the same index");
  assert.equal(searchFiles(await cache.load(fs), query, claude), before, "so the same query gets the same text");
  assert.deepEqual(fs.reads, ["/repos/shop/.gitignore", "/repos/shop/.gitignore"], "only .gitignore is read to walk");
  files["/repos/shop/src/net/retry.ts"] = "// Retry failed requests with jitter.\nexport function retryWithJitter() {}\n";
  times["/repos/shop/src/net/retry.ts"] = 2;
  fs.reads.length = 0;
  const second = await cache.load(fs);
  assert.notEqual(second, first);
  assert.deepEqual(fs.reads, ["/repos/shop/.gitignore", "/repos/shop/src/net/retry.ts"]);
  assert.match(searchFiles(second, query, claude), /retry\.ts/);
});

test("a slow regex can't hold the page: nested quantifiers are refused, and a regex search stops at its time limit", async () => {
  const index = await load();
  // The classic catastrophic pattern, on a line it would backtrack on for minutes.
  const evil = new FileIndex([{ path: "/home/a.txt", text: `${"a".repeat(40)}!\n` }]);
  for (const query of ["/(a+)+$/", "/(\\w*)*x/", "/(a|aa+){2,}$/"]) assert.match(searchFiles(evil, { query }, claude), /^That regex has a quantified group inside another quantifier/, query);
  // A pattern that's merely slow: a clock that jumps 200 ms per read stops it after the first file and says so.
  let t = 0;
  const now = () => (t += 200);
  assert.match(searchFiles(index, { query: "/cart/" }, claude, { now }), /^1 matching line for \/cart\/ in 1 file \(regex too slow: stopped after 1 of 8 files\):/);
  t = 0;
  assert.match(searchFiles(index, { query: "/zebra/" }, claude, { now }), /^No line matches \/zebra\/ so far \(regex too slow: stopped after 1 of 8 files\)/);
  // Exact text has no time limit, and very long lines aren't tested at all.
  t = 0;
  assert.match(searchFiles(index, { query: '"request"' }, claude, { now }), /^\d+ matching lines for "request" in [2-9] files:/);
  const long = new FileIndex([{ path: "/home/min.js", text: `var x="${"needle".repeat(1000)}";\nneedle here\n` }]);
  assert.equal(searchFiles(long, { query: "/needle/" }, claude), "1 matching line for /needle/ in 1 file:\n/home/min.js:2: needle here");
});

test("a repeated group that can match one text two ways is refused at any depth; ordinary patterns still run", () => {
  const evil = new FileIndex([{ path: "/home/a.txt", text: `${"a1".repeat(200)}!\nfoobar(1.2.3)\n` }]);
  const start = performance.now();
  for (const query of ["/((a+))+$/", "/(a|a)+$/", "/(\\w|\\d)+;$/", "/(?:(?:a?b)c)*$/"]) assert.match(searchFiles(evil, { query }, claude), /^That regex has a quantified group inside/, query);
  assert.match(searchFiles(evil, { query: `/${"a?".repeat(26)}${"a".repeat(26)}z/` }, claude), /^That regex has more than 20 quantifiers and choices/);
  assert.match(searchFiles(evil, { query: `/${"(a|a)".repeat(24)}\\d/` }, claude), /^That regex has more than 20 quantifiers and choices/);
  assert.ok(performance.now() - start < 1000);
  for (const query of ["/(foo|baz)bar\\(/", "/(?:foo)+bar/", "/f[(a+)+]*o+bar\\(\\d+(\\.\\d+)?/", "/(\\w+)\\(/"]) assert.match(searchFiles(evil, { query }, claude), /a\.txt:2: foobar/, query);
});

test("a pattern with quantifiers in a row can't hold the page, on one line or many, and says what it passed over", () => {
  const search = (query: string, ...lines: string[]) => {
    const start = performance.now();
    return { text: searchFiles(new FileIndex([{ path: "/home/a.txt", text: `${lines.join("\n")}\n` }]), { query }, claude), ms: performance.now() - start };
  };
  const slow = [["/\\w+\\w+\\w+\\w+\\w+!/", "a1".repeat(100)], ["/a*a*a*a*b/", "a".repeat(500)], ["/(.*a)(.*a)(.*a)(.*a)(.*a)(.*a)x/", "a".repeat(100)], ["/a*a*b/", "a".repeat(2000)], [`/${"(a|a)".repeat(18)}\\d/`, "a".repeat(2000)]] as const;
  for (const [query, line] of slow) assert.match(search(query, line).text, /1 long line not tested/, query);
  // Many lines, each not slow enough to skip alone: the clock stops it.
  for (const [query, line] of [["/a*a*a*a*a*a*a*a*a*a*b/", "a".repeat(20)], ["/a*a*a*b/", "a".repeat(190)]] as const) {
    const { text, ms } = search(query, ...Array<string>(250).fill(line));
    assert.match(text, /too slow/, query);
    assert.ok(ms < 4000, `${query}: ${Math.round(ms)} ms`);
  }
  // Ordinary lines, long ones too, are always searched.
  const many = Array.from({ length: 3000 }, (_, i) => `    const result${i} = await compute(value) + the quick brown fox jumps over. // and so on`);
  for (const query of ["/\\s*\\w+\\s*\\(\\s*\\w+\\s*\\)/", "/\\w+\\s+\\w+\\s+\\w+\\s+\\w+\\s+\\w+\\s+\\w+\\./", "/^\\s*(export\\s+)?(const|let)\\s+\\w+\\s*(:\\s*\\w+)?\\s*=\\s*(await\\s+)?\\w+\\s*\\(.*\\)/"]) {
    const { text } = search(query, ...many);
    assert.match(text, /^3000 matching lines/, query);
    assert.doesNotMatch(text, /too slow|not tested/, query);
  }
  const code = `const total = ${"alpha + beta(1) + ".repeat(40)}gamma(42);`;
  assert.match(search("/\\s*\\w+\\s*\\(\\s*42\\s*\\)/", code).text, /1 matching line/);
  assert.match(search("/\\w+\\s+\\w+\\s+\\w+\\s+\\w+\\s+\\w+\\s+\\w+\\./", "the quick brown fox jumps over.").text, /1 matching line/);
});

test("comments in other languages are found by their words", () => {
  const index = new FileIndex([{ path: "/home/a.ts", text: "// повтор запроса после ошибки\nexport const x = 1;\n" }, { path: "/home/b.ts", text: "// größe der Datei\nexport const y = 2;\n" }]);
  assert.match(searchFiles(index, { query: "повтор запроса" }, claude), /a\.ts/);
  assert.match(searchFiles(index, { query: "größe" }, claude), /b\.ts/);
});
