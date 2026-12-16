// The web chat on a small window, through sendTurn with a fake provider and the real bash shell: a big output saved
// to /tmp/out and read back in pieces, a turn that carries on in a fresh context, and "continue" seeing the last call log.

import assert from "node:assert/strict";
import { test } from "node:test";
import { forProfile, PROFILES, RECENT_CALLS_ID, toolDefs, type ModelCall, type ModelReply, type Provider, type LogTurn } from "@beep/core";
import { sendTurn } from "../src/chat.ts";
import { resetShell } from "../src/tools.ts";
import { tempDisk } from "./disk.ts";

const now = new Date(2026, 10, 30, 12);
const bash = (id: string, command: string): ModelReply => ({ content: [{ type: "tool_use", id, name: "bash", input: { command } }], stop_reason: "tool_use" });
const say = (text: string): ModelReply => ({ content: [{ type: "text", text }], stop_reason: "end_turn" });
const blocks = (req: ModelCall) => (req.messages as { content: unknown }[]).flatMap((m) => (Array.isArray(m.content) ? (m.content as Record<string, any>[]) : []));
const lastResult = (req: ModelCall) => String(blocks(req).filter((b) => b.type === "tool_result").at(-1)?.content ?? "");

function fake(script: (req: ModelCall, n: number) => ModelReply) {
  const sent: ModelCall[] = [];
  const provider: Provider = { name: "Fake", serverTools: false, metered: false, call: async (req) => (sent.push(structuredClone({ ...req, signal: undefined })), script(req, sent.length)) };
  return { provider, sent };
}

function opts(provider: Provider) {
  const store = new Map<string, string>();
  return {
    apiKey: "", model: "lfm3-1.7b", provider, profile: PROFILES.smallLocal, now, disk: tempDisk(),
    store: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) },
  };
}

test("on the small profile a big output is saved whole to /tmp/out, the model reads it back in pieces, and the next turn sees both calls", async () => {
  resetShell();
  const history: LogTurn[] = [];
  const first = fake((req, n) => (n === 1 ? bash("c1", "seq 1 6000") : n === 2 ? bash("c2", "sed -n '5999,6000p' /tmp/out/1.txt") : say("It counts to 6000.")));
  const o = opts(first.provider);
  const r1 = await sendTurn(history, "count to 6000 in the shell", o);
  assert.equal(r1.answer, "It counts to 6000.");
  // The model got the start, the end and the path; the chat's own record keeps the whole output.
  const seen = lastResult(first.sent[1]!);
  assert.match(seen, /^1\n2\n3\n/);
  assert.match(seen, /The whole output is saved at \/tmp\/out\/1\.txt\. Read it in pieces/);
  assert.match(seen, /5999\n6000\n+\[Context: [\d,]+ of 6,000 tokens used/);
  assert.equal(r1.steps[0]!.output!.split("\n").length, 6001);
  assert.equal(lastResult(first.sent[2]!).split("\n\n[Context")[0], "5999\n6000\n", "the saved file is in the shell");
  assert.deepEqual(r1.log.map((l) => l.call), ["$ seq 1 6000", "$ sed -n '5999,6000p' /tmp/out/1.txt"]);
  assert.match(r1.log[0]!.gist, /^1 \| 2 · 6,000 lines, ~[\d,]+ tokens · saved at \/tmp\/out\/1\.txt$/);
  // Told up front that the window is small, in the system prompt.
  assert.match(first.sent[0]!.system, /Your context window is small: 6,000 tokens/);
  // The app's tools on a provider without server tools (the shared list grew with #24, #23, #45, #22, #26 and #21; web search and fetch run in the app), then #37's own.
  assert.deepEqual(first.sent[0]!.tools!.map((t) => t.name), [...forProfile(toolDefs(""), PROFILES.smallLocal).map((d) => d.name), "checkpoint", "plan"]);

  // "continue": the last reply's calls arrive as a recent_calls call the model already made, not as the user's words.
  const second = fake(() => say("Picking up from the saved count."));
  const r2 = await sendTurn(history, "continue", { ...opts(second.provider), lastCalls: r1.log });
  assert.equal(r2.answer, "Picking up from the saved count.");
  const req = second.sent[0]!;
  const use = blocks(req).find((b) => b.type === "tool_use")!;
  assert.deepEqual([use.id, use.name, use.input], [RECENT_CALLS_ID, "recent_calls", {}]);
  assert.match(lastResult(req), /- \$ seq 1 6000 → 1 \| 2 · 6,000 lines.*saved at \/tmp\/out\/1\.txt\n- \$ sed -n '5999,6000p' \/tmp\/out\/1\.txt → 5999 \| 6000/);
  assert.ok(!JSON.stringify(req.messages.filter((m) => typeof (m as { content: unknown }).content === "string")).includes("seq 1 6000"), "nothing in the user's own text");
  assert.equal(r2.prefetch[0]!.tool, "recent_calls");
});

test("on the small profile a turn that outgrows the window carries on in a fresh context, and the user gets one reply", async () => {
  resetShell();
  const big = (i: number) => `for i in $(seq 1 140); do echo "part${i} line $i: some code here"; done`;
  let calls = 0;
  const f = fake((req) => {
    if (calls < 8) return bash(`c${++calls}`, big(calls));
    return say(blocks(req).some((b) => b.name === "checkpoint") ? "Read all eight parts." : "no fresh context?");
  });
  const r = await sendTurn([], "read all the parts", opts(f.provider));
  assert.equal(r.answer, "Read all eight parts.");
  assert.equal(r.log.length, 8);
  const fresh = r.steps.find((s) => s.tool === "checkpoint")!;
  assert.match(fresh.label, /^out of room: carried on in a fresh context \(1 of 4\)$/);
  assert.match(fresh.output!, /- \$ for i in \$\(seq 1 140\); do echo "part1 line \$i: some code here"; done → part1 line 1: some code here \| part1 line 2/);
  for (const req of f.sent) assert.ok(JSON.stringify(req).length / 3.5 < 6000, "every request fits");
});
