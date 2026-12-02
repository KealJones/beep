// The offers eval's pipeline with a scripted model: the case runs through the web chat's turn, the model reads the
// offer's ID out of the packet to mark it, and the score reads the ledger. Also the subagent backend's text plus calls.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PROFILES } from "@beep/core";
import { CASES, clientProvider, runCase } from "../src/offers.ts";
import { SubagentModel } from "../src/subagent.ts";
import type { ModelClient, ModelRequest } from "../src/model.ts";

const reply = (text: string, input?: Record<string, unknown>) => ({
  text,
  toolCalls: input ? [{ id: "o", name: "offers", input }] : [],
  content: [{ type: "text" as const, text }, ...(input ? [{ type: "tool_use" as const, id: "o", name: "offers", input }] : [])],
  usage: { input: 0, output: 0 },
  latencyMs: 0,
});

test("a case runs through the app's turn and is scored on the ledger: the model marks the offer by the ID the packet gave it", async () => {
  const model: ModelClient = {
    async complete(req: ModelRequest) {
      const packet = JSON.stringify(req.messages);
      const id = /\[([0-9a-z-]+\/0)\]/.exec(packet)?.[1];
      return id ? reply("Fair enough.", { mark: [{ id, status: "declined" }] }) : reply("Want me to draft the email?", { make: ["Draft the landlord email"] });
    },
  };
  const c = CASES.find((x) => x.id === "turned-down")!;
  const r = await runCase(c, (s) => clientProvider(model, "m", s), PROFILES.claude, 1);
  assert.equal(r.error, undefined);
  assert.deepEqual(r.checks.map(([, ok]) => ok), [true, true]);
  assert.ok(r.offersTokens[1]! > 0 && r.offersTokens[0] === 0);
  // A model that never calls the tool fails the checks: no words make or close an offer.
  const silent: ModelClient = { complete: async () => reply("Want me to draft the email?") };
  const none = await runCase(c, (s) => clientProvider(silent, "m", s), PROFILES.claude, 1);
  assert.deepEqual(none.checks.map(([, ok]) => ok), [false, false]);
});

test("a subagent answer can hold reply text and several tool calls", async () => {
  const dir = mkdtempSync(join(tmpdir(), "subagent-"));
  const model = new SubagentModel(dir);
  const req: ModelRequest = { model: "m", system: "s", messages: [{ role: "user", content: "hi" }], tools: [{ name: "offers", input_schema: { type: "object" } }], maxTokens: 10, purpose: "reader" };
  await assert.rejects(model.complete(req), /waiting on/);
  const key = (await import("node:fs")).readdirSync(join(dir, "pending"))[0]!;
  writeFileSync(join(dir, "answers", key), 'Sure thing.\n<tool_call>{"name": "offers", "input": {"make": ["a"]}}</tool_call>\n<tool_call>{"name": "offers", "input": {"make": ["b"]}}</tool_call>\nDone.');
  const r = await model.complete(req);
  assert.equal(r.text, "Sure thing.\n\n\nDone.");
  assert.deepEqual(r.toolCalls.map((c) => c.input), [{ make: ["a"] }, { make: ["b"] }]);
  assert.deepEqual(r.content.map((b) => b.type), ["text", "tool_use", "tool_use"]);
});
