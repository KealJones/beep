import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import path from "node:path";
import type { Session } from "@beep/core";
import { Jobs, JOBS_PREFETCH_ID, PREFETCH_ID, PROFILES } from "@beep/core";
import { dayLabel, sendTurn, trimSteps } from "../src/chat.ts";
import { DEFAULT_PERMISSIONS } from "../src/permissions.ts";
import { runTool } from "../src/tools.ts";
import { tempDisk } from "./disk.ts";

function fakeApi(answer: string, status = 200) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetch = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    const body = status === 200 ? { content: [{ type: "text", text: answer }], stop_reason: "end_turn" } : { error: { message: "invalid x-api-key" } };
    return new Response(JSON.stringify(body), { status });
  }) as unknown as typeof globalThis.fetch;
  return { fetch, calls };
}

const now = new Date(2026, 10, 26, 12);

test("a turn sends system, packet, the message, then the packet's search as a search_history call, and saves both turns", async () => {
  const day = (d: number, user: string, assistant: string): Session => {
    const id = dayLabel(new Date(2026, 10, d, 12));
    return { id, date: id, turns: [{ role: "user", content: user }, { role: "assistant", content: assistant }] };
  };
  const history = [
    day(18, "Thinking about repainting the kitchen green.", "Sage green works well with wood."),
    day(19, "Work was rough, the build broke twice.", "Sounds exhausting."),
    day(20, "My dog Biscuit hates the vacuum.", "Poor Biscuit."),
  ];
  const api = fakeApi("Probably, yes.");
  const result = await sendTurn(history, "Does Biscuit still hate the vacuum?", { apiKey: "k", model: "claude-sonnet-5-5", now, fetch: api.fetch });

  assert.equal(api.calls.length, 1);
  const { url, init } = api.calls[0]!;
  assert.equal(url, "https://api.anthropic.com/v1/messages");
  const headers = init.headers as Record<string, string>;
  assert.equal(headers["x-api-key"], "k");
  assert.equal(headers["anthropic-dangerous-direct-browser-access"], "true");
  const body = JSON.parse(String(init.body));
  assert.equal(body.model, "claude-sonnet-5-5");
  assert.match(body.system[0].text, /Today is 2026\/11\/26 \(Thu\)/);
  assert.match(body.messages[0].content, /^<packet>[\s\S]*already ran tool calls[\s\S]*<\/packet>$/);
  assert.deepEqual(body.tools.map((t: { name: string }) => t.name), ["bash", "search_history", "find_code", "job_status", "web_search", "web_fetch"]);
  assert.deepEqual(body.messages.at(-3), { role: "user", content: "Does Biscuit still hate the vacuum?" });
  assert.deepEqual(body.messages.at(-2), { role: "assistant", content: [{ type: "tool_use", id: PREFETCH_ID, name: "search_history", input: { query: "Does Biscuit still hate the vacuum?" } }] });
  const found = body.messages.at(-1).content[0];
  assert.equal(found.tool_use_id, PREFETCH_ID);
  assert.match(found.content, /Biscuit hates the vacuum/);
  // The turn keeps the block and the calls apart, each call with the parameters it was made with and its result.
  assert.doesNotMatch(result.packet, /Biscuit hates the vacuum/);
  assert.deepEqual(result.prefetch, [{ tool: "search_history", id: PREFETCH_ID, input: { query: "Does Biscuit still hate the vacuum?" }, label: "searched past chats for “Does Biscuit still hate the vacuum?”", output: found.content }]);

  assert.equal(result.answer, "Probably, yes.");
  assert.equal(result.sessionId, "2026/11/26 (Thu)");
  assert.equal(result.turn, 0);
  // The trust note is off in the web chat, and a new day has no turns to send raw yet.
  assert.doesNotMatch(result.packet, /best guess/);
  assert.equal(result.rawTurns, 0);
  assert.deepEqual(history.at(-1)!.turns, [
    { role: "user", content: "Does Biscuit still hate the vacuum?" },
    { role: "assistant", content: "Probably, yes." },
  ]);
});

test("with nothing older to find, no packet is sent, only today's turns raw", async () => {
  const history: Session[] = [];
  await sendTurn(history, "hi", { apiKey: "k", model: "m", now, fetch: fakeApi("hello").fetch });
  const api = fakeApi("ok");
  const result = await sendTurn(history, "again", { apiKey: "k", model: "m", now, fetch: api.fetch });
  const { messages } = JSON.parse(String(api.calls[0]!.init.body));
  assert.deepEqual(messages.map((m: { content: string }) => m.content), ["hi", "hello", "again"]);
  assert.equal(result.packet, "");
  assert.equal(result.packetTokens, 0);
  assert.equal(result.rawTurns, 2);
  assert.equal(history.length, 1);
  assert.equal(history[0]!.turns.length, 4);
});

test("a failed call leaves history untouched and surfaces the API's message", async () => {
  const history: Session[] = [];
  await assert.rejects(sendTurn(history, "hi", { apiKey: "bad", model: "m", now, fetch: fakeApi("", 401).fetch }), /invalid x-api-key/);
  assert.deepEqual(history, []);
});

test("tool calls run and go back until the model answers", async () => {
  const replies = [
    { content: [{ type: "text", text: "Let me look." }, { type: "tool_use", id: "t1", name: "bash", input: { command: "echo 6*7 | bc > /home/n.txt; cat /home/n.txt" } }], stop_reason: "tool_use" },
    { content: [{ type: "server_tool_use", id: "s1", name: "web_search", input: { query: "answer" } }], stop_reason: "pause_turn" },
    { content: [{ type: "text", text: "It's 42." }], stop_reason: "end_turn" },
  ];
  const sent: { messages: { role: string; content: unknown }[] }[] = [];
  const fetch = (async (_url: string, init: RequestInit) => {
    sent.push(JSON.parse(String(init.body)));
    return new Response(JSON.stringify(replies[sent.length - 1]), { status: 200 });
  }) as unknown as typeof globalThis.fetch;
  const disk = tempDisk();
  const store = new Map<string, string>();
  const history: Session[] = [];
  const seen: string[] = [];
  const result = await sendTurn(history, "what's 6 times 7?", {
    apiKey: "k", model: "claude-sonnet-5-5", now, fetch, disk,
    store: { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => void store.set(k, v) },
    onStep: (steps) => seen.push(steps.map((s) => `${s.label}${s.running ? " (running)" : ""}`).join(" | ")),
  });

  assert.equal(sent.length, 3);
  // The tool's result goes back as a user turn right after the assistant's call, whole content kept.
  assert.deepEqual(sent[1]!.messages.at(-2), { role: "assistant", content: replies[0]!.content });
  assert.deepEqual(sent[1]!.messages.at(-1), { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "42\n" }] });
  // pause_turn resends with no new user turn.
  assert.deepEqual(sent[2]!.messages.at(-1), { role: "assistant", content: replies[1]!.content });
  assert.equal(result.answer, "It's 42.");
  // Each call shows up as it starts, then settles with its output; the count goes up live.
  const bashLabel = "$ echo 6*7 | bc > /home/n.txt; cat /home/n.txt";
  assert.deepEqual(seen, [`${bashLabel} (running)`, bashLabel, `${bashLabel} | searched the web for “answer”`]);
  assert.deepEqual(result.steps[0], { tool: "bash", id: "t1", input: { command: "echo 6*7 | bc > /home/n.txt; cat /home/n.txt" }, label: bashLabel, output: "42\n" });
  assert.deepEqual(result.steps[1], { tool: "web_search", id: "s1", input: { query: "answer" }, label: "searched the web for “answer”" });
  assert.equal(fs.readFileSync(path.join(disk.root, "home/n.txt"), "utf8"), "42\n");
  // Only the question and the final answer join the history.
  assert.deepEqual(history[0]!.turns.map((t) => t.content), ["what's 6 times 7?", "It's 42."]);
});

test("the model running the prefetched query again gets the same text, and today's raw turns aren't in it", async () => {
  const history: Session[] = [{ id: "2026/11/20 (Fri)", date: "2026/11/20 (Fri)", turns: [{ role: "user", content: "My dog Biscuit hates the vacuum." }, { role: "assistant", content: "Poor Biscuit." }] }];
  await sendTurn(history, "Biscuit chewed the vacuum cord today.", { apiKey: "k", model: "m", now, fetch: fakeApi("Oh no, Biscuit!").fetch });
  const query = "Does Biscuit still hate the vacuum?";
  const replies = [
    { content: [{ type: "tool_use", id: "t1", name: "search_history", input: { query } }], stop_reason: "tool_use" },
    { content: [{ type: "text", text: "Seems so." }], stop_reason: "end_turn" },
  ];
  const sent: { messages: { role: string; content: { content: string }[] }[] }[] = [];
  const fetch = (async (_url: string, init: RequestInit) => {
    sent.push(JSON.parse(String(init.body)));
    return new Response(JSON.stringify(replies[sent.length - 1]), { status: 200 });
  }) as unknown as typeof globalThis.fetch;
  await sendTurn(history, query, { apiKey: "k", model: "m", now, fetch });
  const prefetched = sent[0]!.messages.at(-1)!.content[0]!.content;
  const again = sent[1]!.messages.at(-1)!.content[0]!.content;
  assert.equal(again, prefetched);
  assert.match(prefetched, /Biscuit hates the vacuum/);
  assert.doesNotMatch(prefetched, /cord/, "today's turns ride along raw, so the search leaves them out");
});

test("when the user's settings block search_history, the search stays in the packet block", async () => {
  const history: Session[] = [{ id: "2026/11/20 (Fri)", date: "2026/11/20 (Fri)", turns: [{ role: "user", content: "My dog Biscuit hates the vacuum." }, { role: "assistant", content: "Poor Biscuit." }] }];
  const api = fakeApi("Probably.");
  const permissions = { ...DEFAULT_PERMISSIONS, tools: { search_history: "deny" as const } };
  await sendTurn(history, "Does Biscuit still hate the vacuum?", { apiKey: "k", model: "m", now, fetch: api.fetch, permissions });
  const body = JSON.parse(String(api.calls[0]!.init.body));
  assert.match(body.messages[0].content, /^<packet>[\s\S]*Biscuit hates the vacuum[\s\S]*<\/packet>$/);
  assert.ok(!JSON.stringify(body.messages).includes("tool_use"));
  assert.ok(!body.tools.some((t: { name: string }) => t.name === "search_history"));
});

test("with 0 raw turns, today's earlier turns come back through the packet's search instead", async () => {
  const history: Session[] = [];
  await sendTurn(history, "My cat Mochi loves cardboard boxes.", { apiKey: "k", model: "m", now, fetch: fakeApi("Cute!").fetch });
  const api = fakeApi("Yes.");
  const result = await sendTurn(history, "What does Mochi love?", { apiKey: "k", model: "m", now, rawTurns: 0, fetch: api.fetch });
  const { messages } = JSON.parse(String(api.calls[0]!.init.body));
  assert.equal(messages.length, 4);
  assert.match(messages.at(-1).content[0].content, /cardboard boxes/);
  assert.equal(result.rawTurns, 0);
});

test("code saved in /home comes back as a find_code call, and the model's own find_code agrees", async () => {
  const disk = tempDisk();
  fs.mkdirSync(path.join(disk.root, "home"), { recursive: true });
  fs.writeFileSync(path.join(disk.root, "home/boiler.ts"), "export function scheduleRepair(day: string): boolean {\n  return day === \"Friday\";\n}\n");
  const replies = [
    { content: [{ type: "tool_use", id: "t1", name: "find_code", input: { query: "Should scheduleRepair take a Date?" } }], stop_reason: "tool_use" },
    { content: [{ type: "text", text: "Probably." }], stop_reason: "end_turn" },
  ];
  const sent: { messages: { role: string; content: { type: string; name?: string; content?: string }[] }[] }[] = [];
  const fetch = (async (_url: string, init: RequestInit) => {
    sent.push(JSON.parse(String(init.body)));
    return new Response(JSON.stringify(replies[sent.length - 1]), { status: 200 });
  }) as unknown as typeof globalThis.fetch;
  await sendTurn([], "Should scheduleRepair take a Date?", { apiKey: "k", model: "m", now, fetch, disk });
  const [call, result] = sent[0]!.messages.slice(-2);
  assert.deepEqual(call!.content.map((b) => b.name), ["find_code"]);
  assert.match(result!.content[0]!.content!, /\/home\/boiler\.ts:1/);
  assert.equal(sent[1]!.messages.at(-1)!.content[0]!.content, result!.content[0]!.content);
});

test("a tool that throws keeps its command and is marked an error; server tools keep their input and result", async () => {
  const replies = [
    {
      content: [
        { type: "server_tool_use", id: "s1", name: "web_fetch", input: { url: "https://example.com" } },
        { type: "web_fetch_tool_result", tool_use_id: "s1", content: { type: "web_fetch_result", url: "https://example.com", content: { type: "document", title: "Example", source: { type: "text", data: "Example Domain" } } } },
        { type: "server_tool_use", id: "s2", name: "bash_code_execution", input: { command: "python3 -c 'print(2+2)'" } },
        { type: "bash_code_execution_tool_result", tool_use_id: "s2", content: { type: "bash_code_execution_result", stdout: "4\n", stderr: "", return_code: 0 } },
        { type: "tool_use", id: "t1", name: "bash", input: { command: "ls /home" } },
      ],
      stop_reason: "tool_use",
    },
    { content: [{ type: "text", text: "ok" }], stop_reason: "end_turn" },
  ];
  let n = 0;
  const fetch = (async () => new Response(JSON.stringify(replies[n++]), { status: 200 })) as unknown as typeof globalThis.fetch;
  const broken = { getItem: () => { throw new Error("storage is gone"); }, setItem: () => {} };
  const result = await sendTurn([], "go", { apiKey: "k", model: "m", now, fetch, store: broken, disk: tempDisk() });
  const [page, code, shell] = result.steps;
  assert.deepEqual(page, { tool: "web_fetch", id: "s1", input: { url: "https://example.com" }, label: "read https://example.com", output: "https://example.com\n\nExample\n\nExample Domain" });
  assert.equal(code!.label, "$ python3 -c 'print(2+2)' (Anthropic's sandbox)");
  assert.equal(code!.output, "4\n");
  // The failed call keeps its command and says why, instead of turning into a bare "bash".
  assert.equal(shell!.label, "$ ls /home");
  assert.deepEqual(shell!.input, { command: "ls /home" });
  assert.equal(shell!.isError, true);
  assert.match(shell!.output!, /storage is gone/);
});

test("trimSteps cuts long outputs for this browser and marks them", () => {
  const [long, short] = trimSteps([{ label: "a", output: "x".repeat(5000) }, { label: "b", output: "ok" }]);
  assert.equal(long!.truncated, true);
  assert.equal(long!.output!.length, 4002);
  assert.deepEqual(short, { label: "b", output: "ok" });
});

function scripted(replies: (object | number)[]) {
  const sent: { messages: { role: string; content: unknown }[]; tool_choice?: unknown }[] = [];
  const fetch = (async (_url: string, init: RequestInit) => {
    sent.push(JSON.parse(String(init.body)));
    const r = replies[sent.length - 1]!;
    return typeof r === "number" ? new Response(JSON.stringify({ error: { message: "Overloaded" } }), { status: r }) : new Response(JSON.stringify(r), { status: 200 });
  }) as unknown as typeof globalThis.fetch;
  return { fetch, sent };
}

test("a reply that ends with no text after tool calls is asked again with tools off", async () => {
  const api = scripted([
    { content: [{ type: "text", text: "Checking." }, { type: "tool_use", id: "t1", name: "search_history", input: { query: "vacuum" } }], stop_reason: "tool_use" },
    { content: [], stop_reason: "end_turn" },
    { content: [{ type: "text", text: "Nothing about a vacuum yet." }], stop_reason: "end_turn" },
  ]);
  const history: Session[] = [];
  const result = await sendTurn(history, "did I mention a vacuum?", { apiKey: "k", model: "m", now, fetch: api.fetch });
  assert.equal(api.sent.length, 3);
  assert.deepEqual(api.sent[2]!.tool_choice, { type: "none" });
  // The empty reply isn't sent back; the retry ends on the tool result again.
  assert.equal(api.sent[2]!.messages.at(-1)!.role, "user");
  assert.equal(result.answer, "Nothing about a vacuum yet.");
});

test("a turn that fails after tools ran is kept with a note of where it stopped", async () => {
  const api = scripted([
    { content: [{ type: "text", text: "Starting the job." }, { type: "tool_use", id: "t1", name: "search_history", input: { query: "job" } }], stop_reason: "tool_use" },
    529,
  ]);
  const history: Session[] = [];
  const result = await sendTurn(history, "run it", { apiKey: "k", model: "m", now, fetch: api.fetch });
  assert.equal(result.steps.length, 1);
  assert.match(result.answer, /^Starting the job\.\n\n\(Stopped before finishing: Overloaded\. Tools it ran: .+\.\)$/);
  assert.deepEqual(history[0]!.turns.map((t) => t.role), ["user", "assistant"]);
  assert.equal(history[0]!.turns[1]!.content, result.answer);
});

test("an empty reply with no tool calls of its own gets one retry with tools off and the last-round note", async () => {
  const history: Session[] = [{ id: "2026/11/20 (Fri)", date: "2026/11/20 (Fri)", turns: [{ role: "user", content: "My dog Biscuit hates the vacuum." }, { role: "assistant", content: "Poor Biscuit." }] }];
  const replies = [
    { content: [], stop_reason: "end_turn" },
    { content: [{ type: "text", text: "Still does, probably." }], stop_reason: "end_turn" },
  ];
  const sent: { messages: { role: string; content: unknown }[]; tool_choice?: unknown }[] = [];
  const fetch = (async (_url: string, init: RequestInit) => {
    sent.push(JSON.parse(String(init.body)));
    return new Response(JSON.stringify(replies[sent.length - 1]), { status: 200 });
  }) as unknown as typeof globalThis.fetch;
  const result = await sendTurn(history, "Does Biscuit still hate the vacuum?", { apiKey: "k", model: "m", now, fetch });
  assert.equal(result.answer, "Still does, probably.");
  assert.equal(sent.length, 2);
  assert.equal(sent[0]!.tool_choice, undefined);
  assert.deepEqual(sent[1]!.tool_choice, { type: "none" });
  assert.match(JSON.stringify(sent[1]!.messages.at(-1)), /No more tool calls this turn/);
  // The empty reply isn't kept in the conversation sent back.
  assert.equal(sent[1]!.messages.length, sent[0]!.messages.length);
});

const said = (text: string) => ({ content: [{ type: "text", text }], stop_reason: "end_turn" });
const until = async (done: () => boolean) => {
  while (!done()) await new Promise((r) => setTimeout(r, 20));
};

test("a background job doesn't hold the turn; its result comes as a job_status call next turn, and only until a turn is saved", async () => {
  const api = scripted([
    { content: [{ type: "tool_use", id: "t1", name: "bash", input: { command: "sleep 0.3; echo done", background: true } }], stop_reason: "tool_use" },
    said("On it, job 1 is running."),
    529, // the second turn fails
    said("It printed done."),
    said("Nothing new."),
  ]);
  const store = new Map<string, string>();
  const opts = { apiKey: "k", model: "claude-sonnet-5-5", now, fetch: api.fetch, disk: tempDisk(), store: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) } };
  const jobs = new Jobs([]);
  const history: Session[] = [];
  const first = await sendTurn(history, "run it in the background", { ...opts, jobs });
  // The turn is over while the job still runs.
  assert.equal(first.answer, "On it, job 1 is running.");
  assert.equal(jobs.list[0]!.status, "running");
  assert.match((api.sent[1]!.messages.at(-1)!.content as any)[0].content, /^Started background job 1/);
  assert.equal(first.steps[0]!.label, "$ sleep 0.3; echo done (background job 1)");

  await until(() => !jobs.running().length);
  const jobCall = (body: { messages: { content: unknown }[] }): any => body.messages.flatMap((m) => (Array.isArray(m.content) ? m.content : [])).find((b: { tool_use_id?: string }) => b.tool_use_id === JOBS_PREFETCH_ID);
  await assert.rejects(sendTurn(history, "how'd it go?", { ...opts, jobs }), /Overloaded/);
  assert.match(jobCall(api.sent[2]!).content, /job 1 finished/);

  // The failed turn didn't count: the next one carries the result again, after the message, outside the packet.
  const second = await sendTurn(history, "how'd it go?", { ...opts, jobs });
  const body = api.sent[3]!;
  assert.match(jobCall(body).content, /^Background jobs[^\n]*\n- Background job 1 finished \(exit 0\) after \d+s: sleep 0\.3; echo done\n {2}Output:\n {2}done$/);
  assert.doesNotMatch(JSON.stringify(body.messages.filter((m) => typeof m.content === "string")), /job 1 finished/);
  assert.deepEqual(second.prefetch.at(-1), { tool: "job_status", id: JOBS_PREFETCH_ID, input: {}, label: "checked background jobs", output: jobCall(body).content });

  // Once a turn carried it, the next one doesn't.
  await sendTurn(history, "ok", { ...opts, jobs });
  assert.equal(jobCall(api.sent[4]!), undefined);
});

test("a background job's GitHub write asks through approveJob, not the turn that started it", async () => {
  const disk = tempDisk();
  const store = new Map<string, string>();
  const ctxStore = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) };
  await runTool("bash", { command: "git init /repos/demo && cd /repos/demo && echo a > a && git add a && git commit -m one" }, { history: [], profile: PROFILES.claude, disk, store: ctxStore });
  await disk.git.addRemote({ fs: disk.fs, dir: "/repos/demo", remote: "origin", url: "https://github.com/k/demo.git" });
  const api = scripted([{ content: [{ type: "tool_use", id: "t1", name: "bash", input: { command: "cd /repos/demo && git push", background: true } }], stop_reason: "tool_use" }, said("Pushing in the background.")]);
  const turnAsks: string[] = [];
  const jobAsks: string[] = [];
  const jobs = new Jobs([]);
  await sendTurn([], "push it", {
    apiKey: "k", model: "m", now, fetch: api.fetch, disk, store: ctxStore, jobs,
    permissions: { ...DEFAULT_PERMISSIONS, preset: "auto", capPerHour: Infinity },
    approve: async (a) => (turnAsks.push(a.label), true),
    approveJob: async (id, a) => (jobAsks.push(`${id} ${a.tool}: ${a.label}`), false),
  });
  await until(() => !jobs.running().length);
  assert.deepEqual(turnAsks, []);
  assert.deepEqual(jobAsks, ["1 github_write: Push 1 commit to main in k/demo?"]);
  assert.match(jobs.list[0]!.output!, /didn't allow pushing to main in k\/demo/);
});
