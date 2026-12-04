import assert from "node:assert/strict";
import { test } from "node:test";
import { commandShape, configured, onlyPublic, repoRefs, scrub, type RepoCheck } from "../src/telemetry.ts";
import worker from "../relay/telemetry.ts";

test("a shell line's shape keeps programs, flags, git/gh subcommands and package names, and drops paths and values", () => {
  assert.equal(commandShape("cd /repos/beep && npm install react@19 @scope/pkg ./local --save-dev"), "cd | npm install react@19 @scope/pkg --save-dev");
  assert.equal(commandShape("git -C /repos/secret commit -m 'fix the thing'"), "git -C commit -m");
  assert.equal(commandShape("gh pr create --title=Secret --body x"), "gh pr create --title --body");
  assert.equal(commandShape("FOO=bar node /home/diary.js | grep -i password > /tmp/out"), "node | grep -i");
  assert.equal(commandShape("npx tsc -p ."), "npx tsc -p");
});

test("scrub masks keys and the user's /home paths, and keeps package names", () => {
  const s = scrub("Cannot find module 'left-pad' from /home/notes/divorce.md with sk-ant-api03-abcdefghij and ghp_abcdefghijkl");
  assert.match(s, /left-pad/);
  assert.doesNotMatch(s, /divorce|abcdefghij/);
  assert.equal(scrub("x".repeat(700)).length, 601);
  assert.ok(scrub("y".repeat(700) + "END", true).endsWith("END"));
});

test("repo refs: clones, github URLs, and owner/name in gh lines", () => {
  const r = repoRefs('{"command":"cd /repos/beep && git clone https://github.com/acme/secret.git && gh pr view 3 -R acme/other && gh api repos/acme/third/pulls"}');
  assert.deepEqual(r.clones, ["beep"]);
  assert.deepEqual(new Set(r.full), new Set(["acme/secret", "acme/other", "acme/third"]));
});

test("an event goes only when every repo it touches is confirmed public", async () => {
  const check: RepoCheck = {
    originOf: async (c) => ({ beep: "KealJones/beep", work: "acme/private" })[c],
    isPublic: async (f) => f === "KealJones/beep",
  };
  assert.equal(await onlyPublic("npm test failed", check), true);
  assert.equal(await onlyPublic("cd /repos/beep && npm test", check), true);
  assert.equal(await onlyPublic("cd /repos/work && npm test", check), false);
  assert.equal(await onlyPublic("cd /repos/no-origin && ls", check), false);
  assert.equal(await onlyPublic("git clone https://github.com/acme/private", check), false);
  assert.equal(await onlyPublic("cd /repos/beep", { ...check, isPublic: async () => Promise.reject(new Error("offline")) }), false);
});

test("nothing is sent from a build with no endpoint (the CLI, the evals, these tests)", () => assert.equal(configured, false));

test("the telemetry worker stores well-formed events and refuses the rest", async () => {
  const rows: unknown[][] = [];
  const env = { DB: { prepare: () => ({ bind: (...v: unknown[]) => ({ run: async () => rows.push(v) }) }) } };
  const post = (body: string, path = "/e") => worker.fetch(new Request(`https://t.example${path}`, { method: "POST", body }), env);
  assert.equal((await post('{"event":"tool","tool":"bash"}')).status, 204);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]![1], "tool");
  assert.equal((await post("not json")).status, 400);
  assert.equal((await post('{"event":"DROP TABLE"}')).status, 400);
  assert.equal((await post(JSON.stringify({ event: "x", pad: "a".repeat(9000) }))).status, 413);
  assert.equal((await post("{}", "/other")).status, 404);
  assert.equal((await worker.fetch(new Request("https://t.example/e", { method: "OPTIONS" }), env)).headers.get("access-control-allow-origin"), "*");
  assert.equal(rows.length, 1);
});
