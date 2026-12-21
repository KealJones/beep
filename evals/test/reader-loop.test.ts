// The eval reader runs core's runTurn, the loop the web chat runs: on the small-local profile its reader gets the same
// checkpoint, plan and step contexts, budget line and window as the app.
import { test } from "node:test";
import assert from "node:assert/strict";
import { forProfile, PROFILES, type Session } from "@beep/core";
import type { Question } from "../src/longmemeval.ts";
import { runArm } from "../src/arms.ts";
import { READER_TOOLS } from "../src/tools.ts";
import type { ModelClient, ModelRequest, ModelResponse } from "../src/model.ts";

const question: Question = {
  id: "q1",
  type: "single-session-user",
  question: "Where is my sister moving?",
  date: "2023/05/30 (Tue) 23:40",
  answer: "Denver",
  abstention: false,
  sessions: [{ id: "a", date: "2023/04/20 (Thu) 09:00", turns: [{ role: "user", content: "my sister is moving to Denver next month" }, { role: "assistant", content: "Exciting news for her!" }] }] as Session[],
  evidence: { sessions: ["a"], turns: ["a#0"] },
};

const toolUse = (id: string, name: string, input: Record<string, unknown>): ModelResponse => ({ text: "", toolCalls: [{ id, name, input }], content: [{ type: "tool_use", id, name, input }], usage: { input: 100, output: 10 }, latencyMs: 1 });
const reply = (text: string): ModelResponse => ({ text, toolCalls: [], content: [{ type: "text", text }], usage: { input: 100, output: 10 }, latencyMs: 1 });
const all = (req: ModelRequest) => JSON.stringify(req.messages);

test("the eval reader runs the app's loop: a checkpoint starts a fresh context, plan runs steps, and the final reply comes from their results", async () => {
  const sent: ModelRequest[] = [];
  const model: ModelClient = {
    async complete(req) {
      sent.push(structuredClone(req));
      const text = all(req);
      if (/Every step is done/.test(text)) return reply("Your sister is moving to Denver.");
      if (/Work on it now: Find where she's moving/.test(text)) return req.toolChoice === "none" ? reply("She's moving to Denver.") : toolUse("s1", "search_history", { query: "sister moving" });
      if (/toolu_beep_checkpoint_1/.test(text)) return toolUse("p1", "plan", { goal: "Say where the sister is moving", steps: ["Find where she's moving"] });
      return toolUse("k1", "checkpoint", { summary: "Nothing found yet.", next: "Plan it" });
    },
  };
  const result = await runArm("bare", question, { model, reader: "claude-haiku-5-5", profile: PROFILES.smallLocal });
  assert.equal(result.answer, "Your sister is moving to Denver.");
  assert.equal(result.toolCalls, 1);
  // The same tools, note and budget line the web chat's small profile gets.
  // The web chat's tools (#47's shared list), then #37's own.
  assert.deepEqual(sent[0]!.tools!.map((t) => t.name), [...forProfile(READER_TOOLS, PROFILES.smallLocal).map((t) => t.name), "checkpoint", "plan"]);
  assert.match(sent[0]!.system, /Your context window is small: 6,000 tokens[\s\S]*Context: [\d,]+ of 6,000 tokens used/);
  assert.match(all(sent[1]!), /"name":"checkpoint","input":\{"summary":"Nothing found yet\.","next":"Plan it"\}/);
  const step = sent.find((r) => /Work on it now/.test(all(r)))!;
  assert.ok(step.tools!.some((t) => t.name === "done"));
  // One search per context on small-local, then the step has to say what it found, which becomes its result.
  const final = sent.at(-1)!;
  assert.match(all(final), /Find where she's moving → She's moving to Denver\./);
  assert.equal(final.toolChoice, "none");
});

test("with no tools the eval reader makes one plain call, as before: no harness tools or notes", async () => {
  const sent: ModelRequest[] = [];
  const model: ModelClient = { complete: async (req) => (sent.push(req), reply("Denver.")) };
  await runArm("bare", question, { model, reader: "claude-haiku-5-5", profile: { ...PROFILES.smallLocal, maxToolRounds: 0 } });
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.tools, undefined);
  assert.ok(!/context window is small/.test(sent[0]!.system));
});
