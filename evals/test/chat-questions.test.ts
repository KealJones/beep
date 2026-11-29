import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { lmeDate, toLongMemEval, type ChatQuestion } from "../loop/chat-questions.ts";
import { loadLongMemEval } from "../src/longmemeval.ts";
import type { Picked } from "../loop/pick-chats.ts";

const chat: Picked = {
  source: "claude", id: "c1", title: "t", created: "2026-11-01T17:00:00Z", why: [], noticed: [], compactedAt: 3, tokens: 0,
  turns: [
    { role: "user", content: "fix the parser, oh and my dog Biscuit hates the vacuum", time: "2026-11-01T17:00:00Z" },
    { role: "assistant", content: "Fixed.", time: "2026-11-01T17:01:00Z" },
    { role: "user", content: "now  the  tests", time: "2026-11-01T17:02:00Z" },
    { role: "user", content: "after the cut: Biscuit again", time: "2026-11-02T03:30:00Z" },
  ],
};
const q = (over: Partial<ChatQuestion>): ChatQuestion => ({ id: "q1", chat: "claude-c1", kind: "aside", type: "single-session-user", question: "What's my dog called?", answer: "Biscuit", evidence: [0], quotes: [{ turn: 0, text: "my dog Biscuit" }], ...over });

test("questions become LongMemEval entries the harness loads, haystack cut where the window filled", () => {
  const out = toLongMemEval([q({}), q({ id: "q2", kind: "abstention", abstention: true, evidence: [], quotes: [], absent_terms: ["cat"] })], new Map([["claude-c1", chat]]));
  const path = join(mkdtempSync(join(tmpdir(), "cq-")), "set.json");
  writeFileSync(path, JSON.stringify(out));
  const [a, b] = loadLongMemEval(path);
  assert.equal(a!.sessions[0]!.turns.length, 3);
  assert.deepEqual(a!.evidence, { sessions: ["chat-1"], turns: ["chat-1#0"] });
  assert.equal(a!.date, "2026/11/01 (Sun) 20:30", "asked at the first turn past the cut, Phoenix time");
  assert.equal(a!.sessions[0]!.turns[1]!.time, "2026/11/01 (Sun) 10:01", "each turn keeps its time");
  assert.equal(b!.abstention, true);
  assert.equal(lmeDate("2026-11-01T17:00:00Z"), "2026/11/01 (Sun) 10:00");
});

test("a question that isn't grounded before the cut stops the build", () => {
  const chats = new Map([["claude-c1", chat]]);
  assert.throws(() => toLongMemEval([q({ quotes: [{ turn: 0, text: "my cat Biscuit" }] })], chats), /quote not in turn 0/);
  assert.throws(() => toLongMemEval([q({ evidence: [3], quotes: [{ turn: 3, text: "Biscuit again" }] })], chats), /not before the cut/);
  assert.throws(() => toLongMemEval([q({ id: "q3", abstention: true, evidence: [], quotes: [], absent_terms: ["vacuum"] })], chats), /said before the cut/);
  assert.doesNotThrow(() => toLongMemEval([q({ evidence: [2], quotes: [{ turn: 2, text: "NOW THE TESTS" }] })], chats), "spacing and case don't matter");
});
