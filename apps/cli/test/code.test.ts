import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import type { LogTurn } from "@beep/core";
import { chat, type ChatIO } from "../src/chat.ts";
import { liveFilter, planGist, updatePlan, type Plan } from "../src/claude-code.ts";
import { useFake } from "../../../evals/test/fake-claude.ts";

const now = new Date(2026, 11, 5, 12);
const read = (dir: string, name: string) => JSON.parse(fs.readFileSync(path.join(dir, name), "utf8"));

/** `beep` (chat --code) against the fake Claude Code; `answer` types a line once an ask shows. */
function run(argv: string[], o: Partial<ChatIO> & { dir?: string; answer?: string } = {}) {
  const dir = o.dir ?? fs.mkdtempSync(path.join(os.tmpdir(), "beep-code-"));
  const output = new PassThrough();
  const input = new PassThrough();
  let text = "";
  output.on("data", (d) => {
    text += d;
    if (o.answer !== undefined && /\[n\] no › $/.test(text)) input.write(`${o.answer}\n`), (o.answer = undefined);
  });
  const done = chat(["--code", ...argv, "--dir", dir], { env: {}, output, input, interactive: o.answer !== undefined, loadEmbed: async () => undefined, now: () => now, cwd: o.cwd ?? dir, ...o });
  return { dir, done, text: () => text };
}

test("beep runs each turn as a fresh claude -p session with the packet in place of the history, and keeps the turn", async () => {
  const calls = useFake();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "beep-code-"));
  fs.writeFileSync(path.join(dir, "history.json"), JSON.stringify([{ id: "2026/11/20 (Fri)", date: "2026/11/20 (Fri)", turns: [{ role: "user", content: "My dog Biscuit hates the vacuum." }, { role: "assistant", content: "Poor Biscuit." }] }]));
  const r = run(["--once", "Does Biscuit still hate the vacuum?"], { dir });
  assert.equal(await r.done, 0, r.text());

  const [call] = calls();
  for (const a of ["-p", "--input-format", "--output-format", "--include-partial-messages", "--no-session-persistence", "--append-system-prompt-file"]) assert.ok(call!.args.includes(a), a);
  assert.deepEqual(call!.args.slice(call!.args.indexOf("--permission-prompt-tool"), call!.args.indexOf("--permission-prompt-tool") + 2), ["--permission-prompt-tool", "stdio"]);
  // The evals' rendering of the web chat's prompt: the packet (with the old history in it), then the message. No transcript.
  assert.match(call!.stdin, /^\[user\]\n<packet>[\s\S]*Biscuit hates the vacuum[\s\S]*<\/packet>[\s\S]*\[user\]\nDoes Biscuit still hate the vacuum\?$/);
  assert.equal(call!.cwd, fs.realpathSync(dir));

  assert.match(r.text(), /^Denver\n/m);
  assert.match(r.text(), /sent \d+ tokens in place of \d+ of history/);
  assert.match(r.text(), /1 turn so far: \$[\d.]+ here, about \$[\d.]+ as one long session/);
  const log: LogTurn[] = read(dir, "log.json");
  assert.deepEqual(log.slice(-2).map((t) => t.content), ["Does Biscuit still hate the vacuum?", "Denver"]);
  const record = read(dir, "packets.json")[log.at(-2)!.id];
  assert.equal(record.model, "claude-opus-5-5", "the model Claude Code said it ran");
  assert.equal(record.calls.length, 1);
  assert.equal(record.calls[0].cacheRead, 9200);
});

test("Claude Code's permission asks come to the terminal; [a] sends its suggested rule back, and the plan and calls carry to the next turn", async () => {
  const calls = useFake();
  process.env.FAKE_CLAUDE_MODE = "tool";
  try {
    const r = run(["--once", "say hi"], { answer: "a" });
    assert.equal(await r.done, 0, r.text());
    assert.match(r.text(), /Allow Bash\?[\s\S]*\$ echo hi[\s\S]*\[a\] yes, and don't ask again/);
    const answer = calls()[0]!.answers![0];
    assert.deepEqual(answer.response, { subtype: "success", request_id: "r1", response: { behavior: "allow", updatedInput: { command: "echo hi" }, updatedPermissions: [{ type: "addRules", rules: [{ toolName: "Bash", ruleContent: "echo:*" }] }] } });
    assert.match(r.text(), /· \$ echo hi\n[\s\S]* {4}hi\n/);
    assert.deepEqual(read(r.dir, "plan.json").items.map((i: { status: string }) => i.status), ["completed", "pending"]);

    delete process.env.FAKE_CLAUDE_MODE;
    const again = run(["--once", "and now?"], { dir: r.dir });
    assert.equal(await again.done, 0, again.text());
    // The last reply's calls and the open plan, through core's recent_calls, as the web chat sends them.
    const stdin = calls()[1]!.stdin;
    assert.match(stdin, /\(called recent_calls with \{\}\)/);
    assert.match(stdin, /\$ echo hi → hi/);
    assert.match(stdin, /plan in progress[^\n]*\[x\] say hi; \[ \] say bye/);
  } finally {
    delete process.env.FAKE_CLAUDE_MODE;
  }
});

test("with no one to ask, a permission ask is refused", async () => {
  const calls = useFake();
  process.env.FAKE_CLAUDE_MODE = "tool";
  try {
    const r = run(["--once", "say hi"]);
    assert.equal(await r.done, 0, r.text());
    assert.equal(calls()[0]!.answers![0].response.response.behavior, "deny");
    assert.match(r.text(), /Not allowed/);
  } finally {
    delete process.env.FAKE_CLAUDE_MODE;
  }
});

test("the hidden topics line never shows, and lands on the message as the web chat saves it", async () => {
  useFake();
  process.env.FAKE_CLAUDE_REPLY = "Hi there.\n<topics>life / small talk: said hi</topics>";
  try {
    const r = run(["--once", "hey"]);
    assert.equal(await r.done, 0, r.text());
    assert.doesNotMatch(r.text(), /<to|topics>|small talk/);
    const log: LogTurn[] = read(r.dir, "log.json");
    assert.equal(log.at(-1)!.content, "Hi there.");
    assert.deepEqual(log.at(-2)!.topics, ["life / small talk: said hi"]);
  } finally {
    delete process.env.FAKE_CLAUDE_REPLY;
  }
});

test("the next turn starts in the folder the last one ended in; a failed turn saves nothing", async () => {
  const calls = useFake();
  const moved = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "beep-moved-")));
  process.env.FAKE_CLAUDE_CWD = moved;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "beep-code-"));
  const output = new PassThrough();
  const input = new PassThrough();
  let text = "";
  output.on("data", (d) => (text += d));
  const done = chat(["--code", "--dir", dir], { env: {}, output, input, interactive: false, loadEmbed: async () => undefined, now: () => now, cwd: dir });
  input.end("one\ntwo\n");
  try {
    assert.equal(await done, 0, text);
    assert.deepEqual(calls().map((c) => c.cwd), [fs.realpathSync(dir), moved]);
  } finally {
    delete process.env.FAKE_CLAUDE_CWD;
  }

  process.env.FAKE_CLAUDE_MODE = "auth";
  try {
    const before = fs.readFileSync(path.join(dir, "log.json"), "utf8");
    const r = run(["--once", "three"], { dir });
    assert.equal(await r.done, 1);
    assert.match(r.text(), /Not logged in/);
    assert.equal(fs.readFileSync(path.join(dir, "log.json"), "utf8"), before);
  } finally {
    delete process.env.FAKE_CLAUDE_MODE;
  }
});

test("liveFilter holds back only what could start the topics line", () => {
  let shown = "";
  const f = liveFilter((s) => (shown += s));
  for (const piece of ["All done", ". <", "to", "pics>a / b</topics>"]) f.push(piece);
  f.end();
  assert.equal(shown.trimEnd(), "All done.");
  shown = "";
  f.push("x <t");
  assert.equal(shown, "x ");
  f.push("able>");
  f.end();
  assert.equal(shown, "x <table>");
});

test("the plan follows TodoWrite, the Task tools and ExitPlanMode, and drops out once nothing is open", () => {
  const plan: Plan = { items: [] };
  updatePlan(plan, "TaskCreate", { subject: "write tests" }, { task: { id: "7" } });
  updatePlan(plan, "TaskCreate", { subject: "open the PR" }, { task: { id: "8" } });
  updatePlan(plan, "TaskUpdate", { task_id: "7", status: "completed" });
  assert.equal(planGist(plan)?.gist, "[x] write tests; [ ] open the PR");
  updatePlan(plan, "TaskUpdate", { taskId: "8", status: "completed" });
  assert.equal(planGist(plan), undefined);
  updatePlan(plan, "ExitPlanMode", { plan: "1. refactor" });
  assert.match(planGist(plan)!.gist, /^1\. refactor/);
  updatePlan(plan, "TodoWrite", { todos: [{ content: "a", status: "in_progress" }] });
  assert.equal(planGist(plan)?.gist, "[>] a");
});
