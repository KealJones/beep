import assert from "node:assert/strict";
import { test } from "node:test";
import { link, servedVersion, specifiers, usesModules, type Loader } from "../src/esm.ts";

/** A loader over a path → text map; each module's source is kept under its fake URL. */
function loader(files: Record<string, string>, deps: Record<string, string> = {}, latest?: Loader["latest"]) {
  const sources = new Map<string, string>();
  const l: Loader = {
    read: async (p) => files[p] ?? null,
    url: (s) => {
      const u = `mod:${sources.size}`;
      sources.set(u, s);
      return u;
    },
    deps,
    latest,
  };
  return { l, sources };
}

test("specifiers finds real imports and requires, and skips strings, comments, regexes and templates", () => {
  const code = [
    `console.log("data from 'file'");`,
    `// import "./old"`,
    `/* require("./gone") */`,
    `import a from "lodash";`,
    `const q = s.replace(/'/g, ""); const r = /from 'x'/;`,
    "const t = `import(\"y\") ${ {a: require('./in-hole')}.a } done`;",
    `export { b } from './b';`,
    `const c = require( "./c" ), d = import("./d"), e = import(name), f = x.import("./not");`,
    `import "./side";`,
  ].join("\n");
  assert.deepEqual(
    specifiers(code).map((s) => [s.value, s.require]),
    [["lodash", false], ["./in-hole", true], ["./b", false], ["./c", true], ["./d", false], ["./side", false]],
  );
});

test("usesModules only counts module syntax in code", () => {
  assert.equal(usesModules(`console.log("import x from 'y'")`), false);
  assert.equal(usesModules(`// import x from "y"\n1 + 1`), false);
  assert.equal(usesModules(`import x from "y"`), true);
  assert.equal(usesModules(`const a = 1; export const b = 2`), true);
  assert.equal(usesModules(`const fs = require("fs")`), true);
});

test("link rewrites only real specifiers: text in strings and comments prints as written", async () => {
  const { l, sources } = loader({}, { "lodash-es": "4.17.21" });
  const code = `import { chunk } from "lodash-es";\nconsole.log("data from 'file'"); // import "./old"\n`;
  const url = await link(code, "/home/[eval].mjs", l);
  const out = sources.get(url)!;
  assert.match(out, /from "https:\/\/esm\.sh\/lodash-es@4\.17\.21";/);
  assert.match(out, /console\.log\("data from 'file'"\); \/\/ import "\.\/old"/);
});

test("link follows ./relative files, JSON and require, and Node's own modules", async () => {
  const { l, sources } = loader({
    "/home/app/util.js": `const data = require("./data.json");\nmodule.exports = { n: data.n };`,
    "/home/app/data.json": `{"n": 3}`,
  });
  l.builtins = { "node:fs": "shim:fs" };
  const url = await link(`import u from "./util";\nimport path from "path";\nimport fs from "node:fs";\nconsole.log(u.n);`, "/home/app/main.js", l);
  const main = sources.get(url)!;
  assert.match(main, /from "https:\/\/esm\.sh\/node\/path\.mjs"/);
  assert.match(main, /from "shim:fs"/);
  const util = sources.get(/from "(mod:\d+)"/.exec(main)![1]!)!;
  assert.match(util, /import \* as __beep_r0 from "mod:\d+";/);
  assert.match(util, /export default module\.exports;/);
  assert.equal([...sources.values()].filter((s) => s === "export default {\"n\": 3};").length, 1);
  await assert.rejects(link(`import x from "./missing"`, "/home/a.js", l), /Cannot find module '\.\/missing' imported from \/home\/a\.js/);
});

test("pinning: package.json's exact version is used; a package not there loads latest once and is reported", async () => {
  const asked: string[] = [];
  const { l, sources } = loader({}, { "date-fns": "4.1.0" }, async (name) => (asked.push(name), name === "lodash" ? "4.17.21" : null));
  const url = await link(`import a from "lodash";\nimport fp from "lodash/fp";\nimport d from "date-fns";\nimport m from "mystery";\nimport p from "path";`, "/home/x.js", l);
  const out = sources.get(url)!;
  assert.match(out, /"https:\/\/esm\.sh\/lodash@4\.17\.21"/);
  assert.match(out, /"https:\/\/esm\.sh\/lodash@4\.17\.21\/fp"/);
  assert.match(out, /"https:\/\/esm\.sh\/date-fns@4\.1\.0"/);
  assert.match(out, /"https:\/\/esm\.sh\/mystery"/);
  assert.deepEqual(asked, ["lodash", "mystery"]);
  assert.deepEqual([...l.unpinned!], [["lodash", "4.17.21"], ["mystery", ""]]);
});

test("servedVersion reads the version esm.sh picked", async () => {
  const fetch = (async (url: string) =>
    url.includes("nope") ? new Response("not found", { status: 404 }) : new Response(`/* esm.sh - lodash@4.17.21 */\nexport * from "/lodash@4.17.21/es2022/lodash.mjs";`)) as unknown as typeof globalThis.fetch;
  assert.deepEqual(await servedVersion(fetch, "lodash", "^4"), { status: 200, version: "4.17.21" });
  assert.deepEqual(await servedVersion(fetch, "nope"), { status: 404, version: null });
});
