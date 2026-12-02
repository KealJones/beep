// BEAM's loader, its seeded pick, its judge prompt and score parsing, and the prep script's marker stripping.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { beamDate, beamOrder, beamQuestions, pickConversations, type BeamConversation } from "../src/beam.ts";
import { CONVERSATION } from "./fake-claude.ts";
import { beamJudgePrompt, beamScore, judge } from "../src/judge.ts";
import type { ModelClient, ModelRequest } from "../src/model.ts";

test("time anchors become the dated sessions the packet and reader expect", () => {
  assert.equal(beamDate("March-15-2024"), "2024/03/15 (Fri) 00:00");
  assert.throws(() => beamDate("15/03/2024"));
});

test("questions carry their category as type, the ideal answer, the rubric and evidence; abstention is marked", () => {
  const qs = beamQuestions(CONVERSATION);
  assert.deepEqual(
    qs.map((q) => [q.id, q.type, q.answer, q.abstention]),
    [
      ["beam-100K-7-information_extraction-0", "information_extraction", "March 29.", false],
      ["beam-100K-7-knowledge_update-0", "knowledge_update", "250ms", false],
      ["beam-100K-7-abstention-0", "abstention", "There is no information about that.", true],
      ["beam-100K-7-contradiction_resolution-0", "contradiction_resolution", "You said both; which is it?", false],
    ],
  );
  assert.deepEqual(qs[1]!.evidence, { sessions: ["chat-1", "chat-2"], turns: ["chat-1#0", "chat-2#0"] });
  assert.deepEqual(qs[0]!.rubric, ["LLM response should state: March 29"]);
  // Asked after the last session, and every question shares one history (one compaction summary per conversation).
  assert.equal(qs[0]!.date, "2024/04/05 (Fri) 00:00");
  assert.equal(new Set(qs.map((q) => q.historyKey)).size, 1);
  assert.deepEqual(qs[0]!.sessions[0]!.turns[0], { role: "user", content: "My first sprint ends on March 29." });
});

test("the seeded order is fixed, a permutation, and what --limit takes from", () => {
  const ids = Array.from({ length: 20 }, (_, i) => String(i + 1));
  const order = beamOrder(ids);
  assert.deepEqual(order, beamOrder([...ids].reverse()));
  assert.deepEqual([...order].sort((a, b) => Number(a) - Number(b)), ids);
  assert.notDeepEqual(order, ids);
  const all = ids.map((id) => ({ ...CONVERSATION, conversation_id: id }));
  assert.deepEqual(pickConversations(all, { limit: 3 }).map((c) => c.conversation_id), order.slice(0, 3));
  assert.deepEqual(pickConversations(all, { conversations: ["5", "2"] }).map((c) => c.conversation_id), ["5", "2"]);
  assert.throws(() => pickConversations(all, { conversations: ["99"] }), /No BEAM conversation 99/);
});

test("the judge prompt is BEAM's own, with the rubric item and the response filled in", () => {
  const prompt = beamJudgePrompt("LLM response should state: 250ms", "It's about 250 ms now ($1 well spent).");
  assert.match(prompt, /^\nYou are an expert evaluator tasked with judging whether the LLM's response demonstrates compliance with the specified RUBRIC CRITERION\./);
  assert.ok(prompt.includes("- RUBRIC CRITERION (what to check): LLM response should state: 250ms"));
  assert.ok(prompt.includes("- RESPONSE TO EVALUATE: It's about 250 ms now ($1 well spent)."));
  assert.match(prompt, /NOTE: ONLY output the json object, without any explanation before or after that\n$/);
});

test("scores are read the way BEAM's parse_json_response reads them", () => {
  assert.equal(beamScore('{"score": 1.0, "reason": "ok"}'), 1);
  assert.equal(beamScore('```json\n{"score": 0.5, "reason": "partly"}\n```'), 0.5);
  assert.equal(beamScore('Here: {"score": 0.0, "reason": "missing"} done'), 0);
  assert.throws(() => beamScore("yes"));
  assert.throws(() => beamScore('{"score": 3}'));
});

test("one judge call per rubric item, averaged", async () => {
  const seen: ModelRequest[] = [];
  const scores = ["1.0", "0.5", "0.0"];
  const model: ModelClient = {
    async complete(req) {
      seen.push(req);
      const text = `{"score": ${scores[seen.length - 1]}, "reason": "x"}`;
      return { text, toolCalls: [], content: [{ type: "text", text }], usage: { input: 100, output: 10 }, latencyMs: 1 };
    },
  };
  const q = { ...beamQuestions(CONVERSATION)[0]!, rubric: ["a", "b", "c"] };
  const v = await judge(model, "claude-sonnet-5-5", q, "March 29");
  assert.equal(seen.length, 3);
  assert.equal(v.score, 0.5);
  assert.equal(v.pass, false);
  assert.deepEqual(v.usage, { input: 300, output: 30, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0 });
});

test("the prep script takes BEAM's ->-> markers off the text and keeps them as metadata", { skip: spawnSync("python3", ["--version"]).status !== 0 && "no python3" }, () => {
  const script = new URL("../scripts/prep-beam.py", import.meta.url).pathname;
  const row = {
    conversation_id: 3,
    chat: [
      [
        { role: "user", content: "Can you help with my schedule? ->-> 1,1", id: 0, index: "1,1", question_type: "main_question", time_anchor: "March-15-2024" },
        { role: "assistant", content: "Sure.", id: 1, index: null, question_type: null, time_anchor: null },
        { role: "user", content: "And my microservice? ->-> 8,N/A", id: 2, index: "8,N/A", question_type: "followup_question", time_anchor: null },
      ],
    ],
    probing_questions: "{'abstention': [{'question': 'Why?', 'ideal_response': 'No information.', 'rubric': ['No information']}]}",
  };
  const code = `import importlib.util, json, sys\nspec = importlib.util.spec_from_file_location("prep", sys.argv[1])\nm = importlib.util.module_from_spec(spec)\nspec.loader.exec_module(m)\nprint(json.dumps(m.conversation(json.loads(sys.argv[2]), "100K")))`;
  const out = spawnSync("python3", ["-I", "-B", "-c", code, script, JSON.stringify(row)], { encoding: "utf8" });
  assert.equal(out.status, 0, out.stderr);
  const c = JSON.parse(out.stdout) as BeamConversation;
  assert.deepEqual(c.sessions[0]!.turns.map((t) => [t.content, t.marker]), [["Can you help with my schedule?", "1,1"], ["Sure.", null], ["And my microservice?", "8,N/A"]]);
  assert.equal(c.sessions[0]!.anchor, "March-15-2024");
  assert.deepEqual(c.questions.map((q) => [q.category, q.question]), [["abstention", "Why?"]]);
});
