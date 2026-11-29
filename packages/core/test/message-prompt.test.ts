import { test } from "node:test";
import assert from "node:assert/strict";
import { messagePrompt, PROFILES, type Session } from "../src/index.ts";

const history: Session[] = [{ id: "2026/01/02", date: "2026/01/02", turns: [{ role: "user", content: "My landlord Bob fixed the boiler." }, { role: "assistant", content: "Good to hear." }] }];
const profile = { ...PROFILES.claude, embedSim: undefined };

test("messagePrompt sends the packet ahead of the message when it found something", () => {
  const { sent, prompt } = messagePrompt({ system: "S", history, message: "Who fixed the boiler?", now: "2026/01/03 (Sat) 09:00", profile });
  assert.ok(sent.includes("Bob"));
  assert.equal(prompt.messages[0]!.content, `<packet>\n${sent}\n</packet>`);
  assert.equal(prompt.messages.at(-1)!.content, "Current date: 2026/01/03 (Sat) 09:00\n\nWho fixed the boiler?");
});

test("messagePrompt leaves out a packet that found nothing older", () => {
  const { sent, prompt } = messagePrompt({ system: "S", history, message: "Recommend a sci-fi novel", profile });
  assert.equal(sent, "");
  assert.deepEqual(prompt.messages, [{ role: "user", content: "Recommend a sci-fi novel" }]);
});

test("a turn's time labels what the packet retrieved and never goes to the API", () => {
  const timed: Session[] = [{ id: "d", date: "2026/01/02 (Fri)", turns: [{ role: "user", content: "My landlord Bob fixed the boiler.", time: "2026/01/02 (Fri) 08:15" }, { role: "assistant", content: "Good to hear.", time: "2026/01/02 (Fri) 08:16" }] }];
  const { sent } = messagePrompt({ system: "S", history: timed, message: "Who fixed the boiler?", profile });
  assert.ok(sent.includes("2026/01/02 (Fri) 08:15"));
  const today: Session[] = [{ id: "t", turns: [{ role: "user", content: "hi", time: "x" }, { role: "assistant", content: "hey", time: "y" }] }];
  const { prompt } = messagePrompt({ system: "S", history: today, message: "ok", profile: { ...profile, rawTurns: 2 }, currentSessionId: "t" });
  assert.ok(prompt.messages.every((m) => !("time" in m)));
});
