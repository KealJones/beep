import assert from "node:assert/strict";
import test from "node:test";
import { toHand } from "../loop/to-real-chats.ts";

test("checked questions become real-chats lines asked at the chat's cut, abstentions dropped", () => {
  const out = toHand(
    [
      { chat: "a", question: "Which sofa?", answer: "Blue", evidence: [3] },
      { chat: "a", question: "What about the boat?", answer: "", evidence: [], abstention: true },
      { chat: "b", question: "When?", answer: "Monday", evidence: [1, 2] },
    ],
    (c) => (c === "a" ? 40 : undefined),
  );
  assert.deepEqual(out, [
    { chat: "a", at: 40, question: "Which sofa?", answer: "Blue", evidence: [3] },
    { chat: "b", question: "When?", answer: "Monday", evidence: [1, 2] },
  ]);
});
