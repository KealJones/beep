import assert from "node:assert/strict";
import { test } from "node:test";
import { npmPlan, readScripts } from "../src/npm.ts";

const pkg = JSON.stringify({ scripts: { dev: "vite", test: "node --test", build: "tsc" }, dependencies: { lodash: "^4.17.21" }, devDependencies: { vite: "^5.0.0" } });

test("readScripts merges dependencies and tolerates bad JSON", () => {
  assert.deepEqual(readScripts(pkg)?.deps, { vite: "^5.0.0", lodash: "^4.17.21" });
  assert.equal(readScripts("{nope"), null);
  assert.equal(readScripts(null), null);
});

test("npm install is a no-op that reports the dependencies", () => {
  const p = npmPlan(["install"], pkg);
  assert.equal(p.kind, "text");
  assert.equal(p.kind === "text" && p.exitCode, 0);
  assert.match(p.kind === "text" ? p.stdout : "", /2 dependencies/);
});

test("npm install without package.json fails", () => {
  const p = npmPlan(["install"], null);
  assert.equal(p.kind === "text" && p.exitCode, 1);
});

test("npm run hands back the script line to run in the shell", () => {
  assert.deepEqual(npmPlan(["run", "build"], pkg), { kind: "run", name: "build", line: "tsc" });
  assert.deepEqual(npmPlan(["test"], pkg), { kind: "run", name: "test", line: "node --test" });
  assert.deepEqual(npmPlan(["run", "dev", "--", "--port", "3000"], pkg), { kind: "run", name: "dev", line: "vite --port 3000" });
});

test("npm run with no name lists the scripts; a missing one fails", () => {
  const list = npmPlan(["run"], pkg);
  assert.match(list.kind === "text" ? list.stdout : "", /build: tsc/);
  const miss = npmPlan(["run", "deploy"], pkg);
  assert.equal(miss.kind === "text" && miss.exitCode, 1);
  assert.match(miss.kind === "text" ? miss.stderr ?? "" : "", /missing script: deploy/);
});
