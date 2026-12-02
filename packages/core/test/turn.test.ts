// core's turn loop with a fake model and the small-local profile's 6K window: chaining, big outputs, the cap,
// checkpoint, plan and steps, an asking step, and the last reply's calls. No real model.

import assert from "node:assert/strict";
import { test } from "node:test";
import { gistOf, LAST_ROUND_NOTE, messagePrompt, OFFERS_TOOL, PROFILES, RECENT_CALLS_ID, requestTokens, runTurn, MAX_CHAINS, ContextFullError, type LoopRequest, type ModelReply, type Msg, type TurnInput } from "../src/index.ts";

const profile = PROFILES.smallLocal;
const BASH = { name: "bash", description: "Run bash", input_schema: { type: "object" as const, properties: { command: { type: "string" } }, required: ["command"] } };
const bash = (id: string, command: string): ModelReply => ({ content: [{ type: "tool_use", id, name: "bash", input: { command } }], stop_reason: "tool_use" });
const say = (text: string): ModelReply => ({ content: [{ type: "text", text }], stop_reason: "end_turn" });
const call = (id: string, name: string, input: Record<string, unknown>): ModelReply => ({ content: [{ type: "tool_use", id, name, input }], stop_reason: "tool_use" });

/** About `tokens` tokens of a file: numbered lines. */
const file = (name: string, tokens: number) => {
  const line = (i: number) => `${name} line ${String(i + 1).padStart(4, "0")}: const value = compute();`;
  return Array.from({ length: Math.ceil((tokens * 3.5) / (line(0).length + 1)) }, (_, i) => line(i)).join("\n");
};

const allText = (req: LoopRequest) => JSON.stringify(req.messages);
const lastResult = (req: LoopRequest) => {
  const last = req.messages.at(-1)!;
  return Array.isArray(last.content) ? String(last.content.find((b) => b.type === "tool_result")?.content ?? "") : "";
};
const checkpointOf = (req: LoopRequest) =>
  req.messages.flatMap((m) => (Array.isArray(m.content) ? m.content : [])).find((b) => b.type === "tool_use" && b.name === "checkpoint")?.input as { summary: string; next: string } | undefined;

function turn(over: Partial<TurnInput> & Pick<TurnInput, "call">): TurnInput {
  return {
    profile,
    system: "You are Beep.",
    messages: [{ role: "user", content: "Review PR #31 for me" }],
    request: "Review PR #31 for me",
    tools: () => [BASH],
    runTool: async () => ({ output: "ok" }),
    ...over,
  };
}

test("a turn whose tool outputs total ~20K tokens finishes by chaining fresh contexts, each carrying the calls so far and the round it was on", async () => {
  const sent: LoopRequest[] = [];
  let issued = 0;
  const out = await runTurn(
    turn({
      async call(req) {
        sent.push(structuredClone(req));
        // Every request fits the window with room for the reply.
        assert.ok(requestTokens(req) + profile.answerTokens <= profile.contextWindow, `request of ${requestTokens(req)} tokens`);
        if (issued < 15) return bash(`c${++issued}`, `git show abc123:apps/web/src/file${issued}.ts`);
        return say("Reviewed all 15 files: looks good.");
      },
      runTool: async (c) => ({ output: file(String(c.input.command).split("/").pop()!, 1300) }),
    }),
  );
  // 15 outputs of ~1,300 tokens: about 19,500 tokens of tool output through a 6,000-token window.
  assert.ok(out.log.reduce((n, l) => n + Number(/~([\d,]+) tokens/.exec(l.gist)![1]!.replace(",", "")), 0) > 19_000);
  assert.equal(out.answer, "Reviewed all 15 files: looks good.");
  assert.equal(out.toolCalls, 15);
  assert.ok(out.chains >= 2 && out.chains <= MAX_CHAINS, `${out.chains} chains`);
  assert.equal(out.log.length, 15);
  assert.match(out.log[0]!.call, /^\$ git show abc123:apps\/web\/src\/file1\.ts$/);
  assert.match(out.log[0]!.gist, /^file1\.ts line 0001: const value = compute\(\); \| file1\.ts line 0002: const value = compute\(\); · 102 lines, ~1,312 tokens$/);

  // The first fresh context: the message, then a checkpoint call whose summary lists each earlier call with its gist,
  // then the round it was on, whole, so nothing is run twice.
  const first = sent.findIndex((r) => checkpointOf(r));
  const req = sent[first]!;
  const cp = checkpointOf(req)!;
  assert.equal(req.messages[0]!.content, "Review PR #31 for me");
  assert.match(cp.summary, /^Calls so far, each with a gist of what it returned:\n- \$ git show abc123:apps\/web\/src\/file1\.ts → file1\.ts line 0001/);
  assert.match(cp.next, /Carry on with the user's message from the round below/);
  const carried = cp.summary.match(/^- \$ git show/gm)!.length;
  const round = req.messages.at(-2)!.content as { name?: string; input?: { command?: string } }[];
  assert.equal(round[0]!.input!.command, `git show abc123:apps/web/src/file${carried + 1}.ts`, "the round it was on comes whole, after the gists");
  assert.ok(req.tools!.some((t) => t.name === "checkpoint"));
  // Told up front, with a budget line, and each round's results end with one.
  assert.match(req.system, /Your context window is small: 6,000 tokens/);
  assert.match(req.system, /Context: [\d,]+ of 6,000 tokens used/);
  assert.match(lastResult(sent[1]!), /\[Context: [\d,]+ of 6,000 tokens used \(about [\d,]+ left after room for your reply\)\.( You're running low on room)?/);
  assert.ok(sent.some((r) => /You're running low on room: finish now, or call checkpoint/.test(lastResult(r))), "a low-room note before it fills");
});

test("one giant output is saved whole and the model gets its start, its end, the path and how to read the rest", async () => {
  const saved: string[] = [];
  const sent: LoopRequest[] = [];
  const big = file("main.ts", 20_000);
  const out = await runTurn(
    turn({
      save: async (text) => (saved.push(text), `/tmp/out/${saved.length}.txt`),
      async call(req) {
        sent.push(structuredClone(req));
        return sent.length === 1 ? bash("c1", "git show abc123:apps/web/src/main.ts") : say("It's a big file; I read it in pieces.");
      },
      runTool: async () => ({ output: big }),
    }),
  );
  assert.equal(saved[0], big, "nothing is lost");
  const result = lastResult(sent[1]!);
  assert.ok(result.startsWith("main.ts line 0001"));
  assert.match(result, /too big for your window\. The whole output is saved at \/tmp\/out\/1\.txt\. Read it in pieces: grep -n 'word' \/tmp\/out\/1\.txt, sed -n '120,180p'/);
  assert.ok(result.includes(`${big.split("\n").at(-1)}\n\n[Context`), "and its end");
  assert.ok(requestTokens(sent[1]!) < profile.contextWindow / 2);
  assert.match(out.log[0]!.gist, /saved at \/tmp\/out\/1\.txt$/);
  assert.match(sent[0]!.system, /an output too big for the window is saved to a file/);
});

test("after four fresh contexts the turn stops and asks whether to go on, with where it stands", async () => {
  let n = 0;
  const sent: LoopRequest[] = [];
  const out = await runTurn(
    turn({
      call: async (req) => (sent.push(req), bash(`c${++n}`, `cat part${n}.txt`)),
      runTool: async (c) => ({ output: file(String(c.input.command), 1300) }),
    }),
  );
  assert.equal(out.chains, MAX_CHAINS);
  assert.match(out.answer, /I've started fresh 4 times on it\. Here's where it stands:\n(?:\(\d+ earlier calls left out\)\n)?- \$ cat part\d+\.txt → /);
  assert.match(out.answer, /Want me to keep going\? Say "continue" and I'll pick up from here\.$/);
  assert.ok(n < 40, "no endless loop");
  assert.equal(out.log.length, out.toolCalls);
  // Stopped mid-work: the turn's own note says where it stands. The model was never told to stop, so no request has the last-round note.
  assert.ok(!sent.some((r) => allText(r).includes(LAST_ROUND_NOTE)));
});

/** The text the model gets after everything else in a request: where the last-round note goes. */
const lastText = (req: LoopRequest) => {
  const c = req.messages.at(-1)!.content;
  return typeof c === "string" ? c : (c.filter((b) => b.type === "text").at(-1)?.text ?? "");
};

test("the forced last round asks for the answer from what was found, not a status report", () => {
  assert.match(LAST_ROUND_NOTE, /^No more tool calls this turn\. Answer the user's message now/);
  assert.match(LAST_ROUND_NOTE, /If it isn't in what you found, say so plainly/);
  // "What's left" only when the work was cut off, as one line; no "what you did, where it stands".
  assert.match(LAST_ROUND_NOTE, /Only if the work was cut off partway, add one short line at the end on what's left\.$/);
  assert.doesNotMatch(LAST_ROUND_NOTE, /what you did|where it stands/i);
});

test("which note goes where: the round cap and an empty reply get the last-round note; earlier rounds and a plan's final reply don't", async () => {
  // The round cap (small-local's one search): the round after it has tools off and the note at the end.
  const capped: LoopRequest[] = [];
  const out = await runTurn(
    turn({
      maxRounds: 1,
      async call(req) {
        capped.push(structuredClone(req));
        return capped.length === 1 ? bash("c1", "grep -rn sister notes/") : say("Your sister is moving to Denver.");
      },
    }),
  );
  assert.equal(out.answer, "Your sister is moving to Denver.");
  assert.equal(capped.length, 2);
  assert.ok(!allText(capped[0]!).includes(LAST_ROUND_NOTE), "not while tools are on");
  assert.equal(capped[1]!.toolChoice, "none");
  assert.equal(lastText(capped[1]!), LAST_ROUND_NOTE);

  // A reply with no text right after tool results: once more with tools off and the same note.
  const empty: LoopRequest[] = [];
  await runTurn(
    turn({
      async call(req) {
        empty.push(structuredClone(req));
        if (empty.length === 1) return bash("c1", "ls");
        return empty.length === 2 ? { content: [], stop_reason: "end_turn" } : say("Two files.");
      },
    }),
  );
  assert.equal(empty.length, 3);
  assert.ok(!allText(empty[1]!).includes(LAST_ROUND_NOTE));
  assert.equal(empty[2]!.toolChoice, "none");
  assert.equal(lastText(empty[2]!), LAST_ROUND_NOTE);

  // A plan's final reply has its own prompt ("Write your reply to the user's message now"), so no note.
  const planned: LoopRequest[] = [];
  await runTurn(
    turn({
      async call(req) {
        planned.push(structuredClone(req));
        if (planned.length === 1) return call("p1", "plan", { goal: "Count files", steps: ["List them"] });
        if (/Every step is done/.test(lastResult(req))) return say("Two files.");
        return call("d1", "done", { result: "a.ts, b.ts" });
      },
    }),
  );
  const final = planned.at(-1)!;
  assert.match(lastResult(final), /Every step is done/);
  assert.ok(!planned.some((r) => allText(r).includes(LAST_ROUND_NOTE)));
});

test("a model's own checkpoint: its summary replaces the gists in the fresh context", async () => {
  const sent: LoopRequest[] = [];
  const out = await runTurn(
    turn({
      async call(req) {
        sent.push(structuredClone(req));
        if (sent.length === 1) return bash("c1", "git log --oneline -3");
        if (sent.length === 2) return call("k1", "checkpoint", { summary: "PR #31 adds the local provider; three commits.", next: "Read the diff of local.ts" });
        return say("Done.");
      },
      runTool: async () => ({ output: "39f6a7e On-device model\n0d36f41 Providers" }),
    }),
  );
  assert.equal(out.answer, "Done.");
  const cp = checkpointOf(sent[2]!)!;
  assert.equal(cp.summary, "PR #31 adds the local provider; three commits.");
  assert.equal(cp.next, "Read the diff of local.ts");
  assert.ok(!JSON.stringify(sent[2]!.messages).includes("git log"), "the old context is gone");
});

test("a provider that says the request is too big makes the turn carry on fresh too", async () => {
  let n = 0;
  const out = await runTurn(
    turn({
      async call(req) {
        n++;
        if (n === 1) return bash("c1", "ls");
        if (n === 2) throw new ContextFullError("This message needs 7000 tokens, more than LFM3 1.7B's 6000.", 7000, 6000);
        assert.ok(checkpointOf(req), "fresh context");
        return say("Here it is.");
      },
    }),
  );
  assert.equal(out.answer, "Here it is.");
  assert.equal(out.chains, 1);
});

test("plan, then each step in a fresh context with the goal, plan and earlier results, then a final reply from the results", async () => {
  const sent: LoopRequest[] = [];
  const out = await runTurn(
    turn({
      messages: [{ role: "user", content: "<packet>\nlots of history\n</packet>" }, { role: "user", content: "Review PR #31 for me" }],
      async call(req) {
        sent.push(structuredClone(req));
        const text = allText(req);
        const now = lastResult(req);
        if (sent.length === 1) return call("p1", "plan", { goal: "Review PR #31", steps: ["Read the diff", "Check the tests"] });
        if (/Every step is done/.test(now)) return say("PR #31 looks good: the diff is small and the tests cover it.");
        if (/Work on it now: Read the diff/.test(text) && !/git diff/.test(text)) return bash("b1", "git diff main --stat");
        if (/Work on it now: Read the diff/.test(text)) return call("d1", "done", { result: "3 files changed: local.ts, providers.ts, chat.ts" });
        if (/Work on it now: Check the tests/.test(text)) return call("d2", "done", { result: "local.test.ts covers the template" });
        throw new Error(`unexpected request ${sent.length}`);
      },
      runTool: async () => ({ output: " 3 files changed, 120 insertions(+)" }),
    }),
  );
  assert.equal(out.answer, "PR #31 looks good: the diff is small and the tests cover it.");
  assert.ok(sent[0]!.tools!.some((t) => t.name === "plan"));
  // Step 1: no packet, just the message and the plan call with the step to work on.
  const step1 = sent[1]!;
  assert.deepEqual(step1.messages[0], { role: "user", content: "Review PR #31 for me" });
  assert.ok(!allText(step1).includes("lots of history"));
  assert.match(lastResult(step1), /^Goal: Review PR #31\n\nPlan:\n1\. \[now\] Read the diff\n2\. \[todo\] Check the tests/);
  assert.ok(step1.tools!.some((t) => t.name === "done"));
  // Step 2 sees step 1's result, and not its tool output.
  const step2 = sent.find((r) => /Work on it now: Check the tests/.test(allText(r)))!;
  assert.match(lastResult(step2), /1\. \[done\] Read the diff → 3 files changed: local\.ts, providers\.ts, chat\.ts\n2\. \[now\] Check the tests/);
  assert.ok(!allText(step2).includes("120 insertions"));
  // The final reply: tools stay defined for the plan call, but only an answer is allowed.
  const final = sent.at(-1)!;
  assert.equal(final.toolChoice, "none");
  assert.match(lastResult(final), /What each step found:\n1\. Read the diff → 3 files changed[\s\S]*2\. Check the tests → local\.test\.ts covers the template/);
  assert.deepEqual(out.log.map((l) => l.call), ["plan(“Review PR #31”)", "$ git diff main --stat", "step 1 done: Read the diff", "step 2 done: Check the tests"]);
  assert.equal(out.task, undefined);
});

test("a step that asks the user something pauses the plan and asks, and the answer picks it back up (Squiggle case 19)", async () => {
  const first = await runTurn(
    turn({
      async call(req) {
        if (!/Work on it now/.test(allText(req))) return call("p1", "plan", { goal: "Make a repo", steps: ["Ask what to call it", "Create it"] });
        return say("What should the new repository be called?");
      },
    }),
  );
  assert.equal(first.answer, "What should the new repository be called?");
  assert.equal(first.task?.status, "waiting");
  assert.equal(first.task?.steps[0]!.result, undefined, "the question isn't filed as the step's result");
  assert.equal(first.task?.steps[0]!.status, "asked");

  const sent: LoopRequest[] = [];
  const second = await runTurn(
    turn({
      messages: [{ role: "user", content: "call it bubbles" }],
      request: "call it bubbles",
      lastTask: first.task,
      async call(req) {
        sent.push(structuredClone(req));
        if (/Every step is done/.test(lastResult(req))) return say("Made bubbles.");
        if (/Work on it now: Ask what to call it/.test(allText(req))) return call("d1", "done", { result: "Name: bubbles" });
        return call("d2", "done", { result: "Created KealJones/bubbles" });
      },
    }),
  );
  assert.equal(second.answer, "Made bubbles.");
  assert.deepEqual(sent[0]!.messages[0], { role: "user", content: "Review PR #31 for me" }, "steps keep the request that started the plan");
  assert.match(lastResult(sent[0]!), /You asked: What should the new repository be called\?\n  They said: call it bubbles/);
});

test("\"continue\" sees the last reply's calls as a recent_calls call, and calling it again returns the same", async () => {
  const lastCalls = [
    { call: "$ git fetch origin", gist: "(no output)" },
    { call: "$ git show abc123:apps/web/src/main.ts", gist: "// The page | import … · 1,519 lines, ~20,000 tokens · saved at /tmp/out/1.txt" },
  ];
  const { prompt } = messagePrompt({ system: "s", history: [], message: "continue", profile, lastCalls });
  const use = (prompt.prefetch[0]!.content as { type: string; id: string; name: string }[])[0]!;
  assert.deepEqual([use.type, use.id, use.name], ["tool_use", RECENT_CALLS_ID, "recent_calls"]);
  const result = String((prompt.prefetch[1]!.content as { content: string }[])[0]!.content);
  assert.match(result, /^Your last reply's tool calls, oldest first[\s\S]*\n- \$ git fetch origin → \(no output\)\n- \$ git show abc123:apps\/web\/src\/main\.ts → .*saved at \/tmp\/out\/1\.txt$/);

  const sent: LoopRequest[] = [];
  await runTurn(
    turn({
      messages: prompt.messages as Msg[],
      prefetch: prompt.prefetch as Msg[],
      request: "continue",
      lastCalls,
      async call(req) {
        sent.push(structuredClone(req));
        return sent.length === 1 ? call("r1", "recent_calls", {}) : say("Picking up at main.ts.");
      },
    }),
  );
  assert.ok(sent[0]!.tools!.some((t) => t.name === "recent_calls"), "defined, since the history calls it");
  assert.equal(lastResult(sent[1]!).replace(/\n\n\[Context[^\]]*\]$/, ""), result);
});

test("the claude profile gets none of the small-window extras, and still never stops for room", async () => {
  const sent: LoopRequest[] = [];
  const out = await runTurn(
    turn({
      profile: PROFILES.claude,
      async call(req) {
        sent.push(structuredClone(req));
        return sent.length === 1 ? bash("c1", "ls") : say("ok");
      },
    }),
  );
  assert.equal(out.answer, "ok");
  assert.equal(sent[0]!.system, "You are Beep.");
  assert.deepEqual(sent[0]!.tools!.map((t) => t.name), ["bash"]);
  assert.equal(lastResult(sent[1]!), "ok", "no budget line");
});

test("a gist counts lines without the trailing newline", () => {
  assert.match(gistOf("hello\nhome\nrepos\ntmp\n"), / · 4 lines, /);
});

test("offers calls are recorded, never run: text with only offers calls ends the turn in one call; with other calls they get 'Recorded.'", async () => {
  const offersCall = (id: string, input: Record<string, unknown>) => ({ type: "tool_use", id, name: OFFERS_TOOL.name, input });
  const tools = () => [BASH, OFFERS_TOOL];
  let calls = 0;
  const ran: string[] = [];
  const one = await runTurn(
    turn({
      tools,
      runTool: async (c) => (ran.push(c.name), { output: "ok" }),
      call: async () => (calls++, { content: [{ type: "text", text: "Fixed. Want me to add a test too?" }, offersCall("o1", { make: ["Add a test"], mark: [{ id: "r/0", status: "done" }] })], stop_reason: "tool_use" }),
    }),
  );
  assert.equal(calls, 1);
  assert.equal(one.answer, "Fixed. Want me to add a test too?");
  assert.deepEqual(one.offers, [{ make: ["Add a test"], mark: [{ id: "r/0", status: "done" }] }]);
  assert.equal(ran.length, 0);
  assert.equal(one.toolCalls, 0);
  // Beside a bash call the offers call gets its result and the turn goes on; a call with nothing usable gets an error.
  const sent: LoopRequest[] = [];
  const replies: ModelReply[] = [
    { content: [{ type: "text", text: "Checking." }, offersCall("o2", { make: ["Ship it"] }), { type: "tool_use", id: "b1", name: "bash", input: { command: "ls" } }], stop_reason: "tool_use" },
    { content: [offersCall("o3", { make: [] })], stop_reason: "tool_use" },
    say("Done."),
  ];
  const two = await runTurn(turn({ profile: PROFILES.claude, tools, runTool: async (c) => (ran.push(c.name), { output: "a.txt" }), call: async (req) => (sent.push(structuredClone(req)), replies.shift()!) }));
  assert.equal(two.answer, "Done.");
  assert.deepEqual(two.offers, [{ make: ["Ship it"] }]);
  assert.deepEqual(ran, ["bash"]);
  const results = (req: LoopRequest) => (req.messages.at(-1)!.content as { tool_use_id?: string; content?: unknown; is_error?: boolean }[]).map((b) => [b.tool_use_id, b.content, b.is_error ?? false]);
  assert.deepEqual(results(sent[1]!), [["o2", "Recorded.", false], ["b1", "a.txt", false]]);
  assert.match(String(results(sent[2]!)[0]![1]), /^Nothing recorded/);
  assert.ok(!two.log.some((g) => g.call.startsWith("offers")), "offers calls stay out of the call log");
});
