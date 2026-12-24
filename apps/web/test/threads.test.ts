import assert from "node:assert/strict";
import { test } from "node:test";
import { Jobs, JOBS_PREFETCH_ID, migrateDays, newTurn, STATUS_NOTE, TOPICS_NOTE, type LogTurn } from "@beep/core";
import { sendTurn } from "../src/chat.ts";
import { asThreads, mergeThreads, newThread, sendThreadTurn, threadSessions, threadsNote, turnText, wrapUp, type Thread } from "../src/threads.ts";
import { PINNED_SYSTEM } from "./pinned.ts";

function fakeApi(...answers: string[]) {
  const bodies: any[] = [];
  const fetch = (async (_u: string, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)));
    return new Response(JSON.stringify({ content: [{ type: "text", text: answers[bodies.length - 1] ?? "ok" }], stop_reason: "end_turn" }), { status: 200 });
  }) as unknown as typeof globalThis.fetch;
  return { fetch, bodies };
}

const now = new Date(2026, 10, 27, 12);
const day = "2026/11/27 (Fri)";

test("a thread hangs off its message, keeps its own turns, and searches the main chat", async () => {
  const history = migrateDays([
    { id: "2026/11/20 (Fri)", turns: [{ role: "user", content: "The garage door code is 4417." }, { role: "assistant", content: "Noted." }] },
    { id: day, turns: [{ role: "user", content: "Should I repaint the garage?" }, { role: "assistant", content: "Sure, sage green would suit it." }] },
  ]);
  const t = newThread(history[3]!.id, "assistant", history[3]!.content, now);
  const api = fakeApi("Sage or olive.", "Olive it is.");
  await sendThreadTurn(t, history, [t], "What was the garage door code again?", { apiKey: "k", model: "m", now, fetch: api.fetch });
  const first = api.bodies[0];
  // Byte for byte what a thread sent before the system prompt moved to core, the turn it answered included.
  assert.equal(
    first.system[0].text,
    `${PINNED_SYSTEM}\n\nThis is a side thread the user branched off one message in the main chat, to talk about it on its own. ` +
      `Just before it in the main chat:\nuser: Should I repaint the garage?\n` +
      `That message (yours):\n"""\nSure, sage green would suit it.\n"""\n` +
      "Stay on it. Use your tools here to act on what you two decide. When the user wraps up, a short record of this thread goes back to the main chat." +
      `\n\nToday is ${day}.\n\n${TOPICS_NOTE} ${STATUS_NOTE}`,
  );
  // The packet's search finds the main chat, inside the packet block ahead of the message.
  assert.match(first.messages[0].content, /^<packet>[\s\S]*garage door code is 4417[\s\S]*<\/packet>$/);
  assert.deepEqual(first.messages.at(-1), { role: "user", content: "What was the garage door code again?" });
  assert.ok(!JSON.stringify(first.messages).includes("tool_use"));
  assert.equal(t.title, "What was the garage door code again?");

  await sendThreadTurn(t, history, [t], "Let's do olive.", { apiKey: "k", model: "m", now, fetch: api.fetch });
  // The thread's own turns go word for word; the main chat's today turns are only found through the packet.
  const msgs = api.bodies[1].messages.filter((m: { content: unknown }) => typeof m.content === "string").map((m: { content: string }) => m.content);
  assert.deepEqual(msgs.slice(-3), ["What was the garage door code again?", "Sage or olive.", "Let's do olive."]);
  assert.ok(!msgs.includes("Should I repaint the garage?"));
  assert.equal(t.turns.length, 4);
  // Thread turns get IDs like the main chat's; the reply names its message, and only role and content go to the API.
  assert.equal(t.turns[1]!.re, t.turns[0]!.id);
  assert.ok(!JSON.stringify(api.bodies[1].messages).includes(t.turns[0]!.id));
  assert.equal(history.length, 4, "the main chat is untouched");
});

test("Copy and Branch from here take a message's markdown source, not its rendered text", async () => {
  const reply = "Here's [the PR](https://github.com/KealJones/beep/pull/33):\n\n```\nnpm test\n```\n\n- one\n- two";
  const history = migrateDays([{ id: day, turns: [{ role: "user", content: "Where's the PR?\n\n[Attached: shot.png]" }, { role: "assistant", content: reply }] }]);
  const [asked, answered] = history as [LogTurn, LogTurn];
  assert.equal(turnText(history, answered.id), reply);
  assert.equal(turnText(history, asked.id), "Where's the PR?", "the attached-files note isn't part of the message");
  assert.equal(turnText(history, "20260101-000000000-zzzz"), undefined);

  // Branching off it sends the model the link and the code block whole.
  const t = newThread(answered.id, "assistant", turnText(history, answered.id)!, now);
  const api = fakeApi("Sure.");
  await sendThreadTurn(t, history, [t], "Is it merged?", { apiKey: "k", model: "m", now, fetch: api.fetch });
  assert.match(api.bodies[0].system[0].text, /\[the PR\]\(https:\/\/github\.com\/KealJones\/beep\/pull\/33\)/);
  assert.match(api.bodies[0].system[0].text, /```\nnpm test\n```\n\n- one\n- two/);
});

test("open threads ride on the main chat's packet as loose ends, wrapped ones as records", async () => {
  const t = newThread(`${day}#0`, "user", "Should I repaint the garage?", now);
  t.title = "Garage colors";
  t.turns.push(newTurn("user", "Garage colors?", now), newTurn("assistant", "Olive works.", now));
  assert.match(threadsNote([t], day), /Open, not wrapped up: “Garage colors”, last said: Olive works\./);

  const api = fakeApi("Picked olive for the garage and ordered a sample pot.");
  await wrapUp(t, `${day}#3`, { apiKey: "k", model: "m", now, fetch: api.fetch });
  assert.equal(api.bodies[0].tools, undefined, "wrapping up is one plain call");
  assert.equal(t.wrap, "Picked olive for the garage and ordered a sample pot.");
  assert.equal(t.after, `${day}#3`);
  assert.match(threadsNote([t], day), /Wrapped up: “Garage colors”: Picked olive/);
  assert.equal(threadsNote([t], "2026/11/28 (Sat)"), "", "a wrap from another day is found by search, not listed");
  assert.match(threadSessions([t])[0]!.turns.at(-1)!.content, /^Wrap-up: Picked olive/);

  // The main chat gets the note even when its own search finds nothing.
  const main = fakeApi("Yep.");
  const r = await sendTurn([], "hi", { apiKey: "k", model: "m", now, fetch: main.fetch, note: threadsNote([t], day), extraSessions: threadSessions([t]) });
  assert.match(main.bodies[0].messages[0].content, /^<packet>[\s\S]*Wrapped up: “Garage colors”/);
  assert.match(r.packet, /Garage colors/);
});

test("a thread's reply loses its topics line, the names go on its user turn, and its turns go out as role and content", async () => {
  const t = newThread(`${day}#1`, "assistant", "Sure.", now);
  const api = fakeApi("Olive.\n<topics>home / garage paint</topics>", "Done.");
  const first = await sendThreadTurn(t, [], [t], "Which green?", { apiKey: "k", model: "m", now, fetch: api.fetch });
  assert.equal(first.answer, "Olive.");
  assert.deepEqual(t.turns.map(({ role, content, topics, re }) => ({ role, content, ...(topics ? { topics } : {}), ...(re ? { re } : {}) })), [{ role: "user", content: "Which green?", topics: ["home / garage paint"] }, { role: "assistant", content: "Olive.", re: t.turns[0]!.id }]);
  // In the main chat's search the turn carries its own day, so its topics count from when it was said.
  assert.deepEqual(threadSessions([t])[0]!.turns[0], { role: "user", content: "Which green?", id: t.turns[0]!.id, date: day, topics: ["home / garage paint"] });
  await sendThreadTurn(t, [], [t], "ok", { apiKey: "k", model: "m", now, fetch: api.fetch });
  assert.ok(api.bodies[1].messages.every((m: object) => !("topics" in m)));
});

test("talking again in a wrapped thread reopens it", async () => {
  const t = newThread(`${day}#0`, "user", "x", now);
  t.title = "x";
  t.turns.push(newTurn("user", "a", now), newTurn("assistant", "b", now));
  t.wrap = "done";
  t.after = `${day}#1`;
  await sendThreadTurn(t, [], [t], "one more thing", { apiKey: "k", model: "m", now, fetch: fakeApi("sure").fetch });
  assert.equal(t.wrap, undefined);
  assert.equal(t.after, undefined);
});

test("attachments go to the model as image and document blocks, and the saved turn names them", async () => {
  const api = fakeApi("A cat.");
  const history: LogTurn[] = [];
  await sendTurn(history, "what is this?", { apiKey: "k", model: "m", now, fetch: api.fetch, attachments: [{ name: "cat.jpg", type: "image/jpeg", data: "AAA" }, { name: "menu.pdf", type: "application/pdf", data: "BBB" }] });
  assert.deepEqual(api.bodies[0].messages.at(-1).content, [
    { type: "image", source: { type: "base64", media_type: "image/jpeg", data: "AAA" } },
    { type: "document", source: { type: "base64", media_type: "application/pdf", data: "BBB" }, title: "menu.pdf" },
    { type: "text", text: "what is this?" },
  ]);
  assert.equal(history[0]!.content, "what is this?\n\n[Attached: cat.jpg, menu.pdf]");
});

test("a side thread's turn gets its own jobs' results as a job_status call, and marks them seen there only", async () => {
  const t = newThread(`${day}#0`, "user", "Clone the big repo?", now);
  const jobs = new Jobs([]);
  jobs.at(t.id).start("git clone big/repo", async () => ({ output: "Cloned.", exitCode: 0 }));
  jobs.at().start("echo main", async () => ({ output: "main", exitCode: 0 }));
  await new Promise((r) => setTimeout(r, 5));
  const api = fakeApi("It cloned fine.");
  await sendThreadTurn(t, [], [t], "did it work?", { apiKey: "k", model: "m", now, fetch: api.fetch, jobs });
  const result = api.bodies[0].messages.at(-1).content.at(-1);
  assert.equal(result.tool_use_id, JOBS_PREFETCH_ID);
  assert.match(result.content, /job 1 finished \(exit 0\)[^\n]*: git clone big\/repo\n {2}Output:\n {2}Cloned\.$/);
  assert.doesNotMatch(result.content, /echo main/, "the main chat's own job isn't the thread's");
  assert.deepEqual(jobs.at(t.id).report().ids, []);
  assert.deepEqual(jobs.at().report().ids, ["1", "2"], "the main chat hasn't seen either");
});

test("a thread stays on its topic: unanswered offers from the main chat aren't brought up there", async () => {
  const history = migrateDays([
    { id: "2026/11/20 (Fri)", turns: [{ role: "user", content: "the shard upload keeps failing" }, { role: "assistant", content: "It's the 64 MB limit. Should I write a script that splits the files?" }] },
    { id: day, turns: [{ role: "user", content: "Should I repaint the garage?" }, { role: "assistant", content: "Sure, sage green would suit it." }] },
  ]);
  const t = newThread(history[3]!.id, "assistant", history[3]!.content, now);
  const api = fakeApi("Olive.");
  await sendThreadTurn(t, history, [t], "which green paint brands hold up outdoors", { apiKey: "k", model: "m", now, fetch: api.fetch });
  assert.doesNotMatch(JSON.stringify(api.bodies[0].messages), /never answered|splits the files/);
});

test("threads another tab saved merge in: new threads, new turns, and a wrap-up nobody has talked past", () => {
  const turns = (n: number) => Array.from({ length: n }, (_, i) => newTurn(i % 2 ? "assistant" : "user", `t${i}`, new Date(Date.UTC(2026, 11, 1, 9, i))));
  const all = turns(4);
  const base = { ...newThread("p", "user", "hi", new Date(Date.UTC(2026, 11, 1))), title: "x" };
  const mine = { ...base, turns: all.slice(0, 2) };
  const list = [mine];
  assert.equal(mergeThreads(list, [{ ...base, turns: all }, { ...base, id: "other", turns: all.slice(0, 2) }]), true);
  assert.deepEqual([list.length, mine.turns.length, list[0] === mine], [2, 4, true]);
  assert.equal(mergeThreads(list, [{ ...base, turns: all, wrap: "Done." }]), true);
  assert.equal(mine.wrap, "Done.");
  // Talking on reopened it here; the older saved copy's record doesn't come back.
  delete (mine as Thread).wrap;
  mine.turns.push(...turns(6).slice(4));
  assert.equal(mergeThreads(list, [{ ...base, turns: all, wrap: "Done." }]), false);
  assert.equal(mine.wrap, undefined);
  assert.deepEqual(asThreads([base, { id: "bad" }, null, { ...base, turns: [{ role: "x" }] }]), [base]);
});
