// Hooks: which fire for a command, in what order, and what add_hook accepts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { addHook, firingHooks, hooksIn, matchesCommand, type Hook } from "../src/index.ts";

const RULE = "From now on always run the tests before you push.";
const said = [`ok cool. ${RULE}`];
const hook = (over: Partial<Hook> = {}): Hook => ({ id: "h", when: "before", match: "git push", run: "npm test", rule: RULE, scope: "everywhere", ...over });

test("a match is the command name, then its words among the arguments in order", () => {
  assert.ok(matchesCommand("git push", ["git", "push"]));
  assert.ok(matchesCommand("git push", ["git", "push", "-u", "origin", "agent/x"]));
  assert.ok(matchesCommand("git push", ["git", "-C", "/repos/x", "push"]));
  assert.ok(matchesCommand("npm run build", ["npm", "run", "build", "--", "--watch"]));
  assert.ok(matchesCommand("git", ["git", "status"]));
  assert.ok(!matchesCommand("git push", ["git", "commit", "-m", "push it"]), "a word inside an argument isn't the argument");
  assert.ok(!matchesCommand("git push", ["gh", "push"]));
  assert.ok(!matchesCommand("npm run build", ["npm", "build", "run"]), "order counts");
});

test("hooks fire in the order they were added, only when on, in scope and for their side", () => {
  const a = hook({ id: "a", run: "echo one" });
  const b = hook({ id: "b", run: "echo two" });
  const off = hook({ id: "off", off: true });
  const after = hook({ id: "after", when: "after" });
  const tilde = hook({ id: "tilde", scope: "/repos/tilde" });
  const hooks = [a, b, off, after, tilde];
  const push = ["git", "push"];
  assert.deepEqual(firingHooks(hooks, "before", push, "/home").map((h) => h.id), ["a", "b"]);
  assert.deepEqual(firingHooks(hooks, "before", push, "/repos/tilde/src").map((h) => h.id), ["a", "b", "tilde"]);
  assert.deepEqual(firingHooks(hooks, "before", push, "/repos/tilde-old").map((h) => h.id), ["a", "b"], "a sibling folder with the same start isn't in scope");
  assert.deepEqual(firingHooks(hooks, "after", push, "/home").map((h) => h.id), ["after"]);
  assert.deepEqual(firingHooks(hooks, "before", ["git", "status"], "/home"), []);
});

test("the hooks a line could fire: any whose command shows up in it as a word", () => {
  const git = hook({ id: "git" });
  const npm = hook({ id: "npm", match: "npm run build" });
  const off = hook({ id: "off", off: true });
  const ids = (line: string) => hooksIn([git, npm, off], line).map((h) => h.id);
  assert.deepEqual(ids("cd /repos/x && git push"), ["git"]);
  assert.deepEqual(ids("for b in a c; do git -C /repos/$b push; done"), ["git"]);
  assert.deepEqual(ids("echo $(git log -1) && npm run build"), ["git", "npm"]);
  assert.deepEqual(ids("ls /home/gitstuff; cat legit.txt; cat .git/config"), []);
  assert.deepEqual(ids("ls"), []);
});

test("add_hook adds a hook from the user's own sentence, once", () => {
  const hooks: Hook[] = [];
  const r = addHook(hooks, { when: "before", match: " git  push ", run: "npm test", rule: RULE }, said);
  assert.ok("hook" in r && r.added);
  assert.deepEqual(hooks, [{ id: r.hook.id, when: "before", match: "git push", run: "npm test", rule: RULE, scope: "everywhere" }]);
  assert.match(r.text, /Added: before `git push`, `npm test` runs on its own/);
  const again = addHook(hooks, { when: "before", match: "git push", run: "npm test", rule: RULE, scope: "Everywhere" }, said);
  assert.ok("hook" in again && !again.added && again.hook === hooks[0]);
  assert.equal(hooks.length, 1);
  hooks[0]!.off = true;
  const offAgain = addHook(hooks, { when: "before", match: "git push", run: "npm test", rule: RULE }, said);
  assert.ok("text" in offAgain && /turned off by the user/.test(offAgain.text));
  assert.equal(hooks[0]!.off, true, "the model can't turn a hook back on");
});

test("add_hook takes a folder scope and refuses what doesn't hold up", () => {
  const hooks: Hook[] = [];
  const scoped = addHook(hooks, { when: "after", match: "git commit", run: "git log -1", rule: "always run the tests before you push", scope: "/repos/tilde/" }, said);
  assert.ok("hook" in scoped && scoped.hook.scope === "/repos/tilde");
  const err = (input: Record<string, unknown>) => {
    const r = addHook(hooks, { when: "before", match: "git push", run: "npm test", rule: RULE, ...input }, said);
    return "error" in r ? r.error : "";
  };
  assert.match(err({ rule: "Always push straight to main." }), /isn't in anything the user said/);
  assert.match(err({ rule: "" }), /rule must be/);
  assert.match(err({ when: "during" }), /when must be/);
  assert.match(err({ match: "./build.sh" }), /match must start with a command name/);
  assert.match(err({ match: "if" }), /match must start with a command name/);
  assert.match(err({ match: "command git" }), /match must start with a command name/);
  assert.match(err({ run: " " }), /run must be/);
  assert.match(err({ scope: "tilde" }), /scope must be/);
  assert.equal(hooks.length, 1);
});
