import assert from "node:assert/strict";
import test from "node:test";
import { labelTopics, splitTopics, topicNote } from "../src/labels.ts";

// A fake embedder with one axis per subject: a text points along each subject as often as it names its words.
const AXES = [/tilde|gpu|kernel/g, /garden|tomato|soil/g, /dash|school|homework/g];
const embed = (text: string) => {
  const v = new Float32Array(AXES.map((re) => text.toLowerCase().match(re)?.length ?? 0));
  const n = Math.hypot(...v) || 1;
  return v.map((x) => x / n);
};
const user = (content: string, topics?: string[]) => ({ role: "user" as const, content, ...(topics && { topics }) });
const says = (content: string) => ({ role: "assistant" as const, content });

test("splitTopics takes the hidden line off the reply and keeps up to three clean names", () => {
  assert.deepEqual(splitTopics("Sure, done.\n\n<topics>Tilde Engine; garden soil;tilde engine; a; b</topics>\n"), { reply: "Sure, done.", topics: ["tilde engine", "garden soil", "a"] });
  assert.deepEqual(splitTopics("No line here."), { reply: "No line here." });
  assert.deepEqual(splitTopics("Mentions <topics>x</topics> mid-reply, then more."), { reply: "Mentions <topics>x</topics> mid-reply, then more." });
  assert.deepEqual(splitTopics("Empty.<topics> ; </topics>"), { reply: "Empty." });
});

test("topicNote lists the names in use, most recent first, without repeats", () => {
  const history = [{ id: "a", turns: [user("x", ["garden soil"]), says("ok"), user("y", ["tilde engine", "garden soil"])] }];
  assert.equal(topicNote(history), "Topics so far: tilde engine; garden soil");
  assert.equal(topicNote([{ id: "b", turns: [user("hi")] }]), "");
});

test("turns group by name, near-identical names merge, and a topic shows the name used most", () => {
  const history = [
    { id: "a", turns: [user("The kernel crashed", ["tilde"]), says("Fixed."), user("Tomato soil question", ["garden"])] },
    { id: "b", turns: [user("Kernel rewrite is faster", ["tilde"]), user("More kernel work", ["tilde kernel"])] },
  ];
  // "tilde kernel" lands on the tilde axis too, so it reads as the same thing.
  const { of, topics } = labelTopics(history, embed, { same: 0.9 });
  assert.deepEqual(of.get("a#0"), of.get("b#1"));
  assert.notDeepEqual(of.get("a#0"), of.get("a#2"));
  assert.equal(topics.length, 2);
  assert.deepEqual(topics[0], { id: 0, name: "tilde", turns: [{ sessionId: "a", turn: 0 }, { sessionId: "b", turn: 0 }, { sessionId: "b", turn: 1 }] });
});

test("unnamed turns join the closest named topic, read with the reply they answer, or stay unlabeled", () => {
  const history = [
    // Older history from before replies named topics: no names anywhere in this session.
    { id: "old", turns: [user("Dash came home with school homework"), says("Here's a plan for the tomato bed."), user("Sounds good, ordering that tonight"), user("Totally unrelated words here")] },
    { id: "new", turns: [user("Homework help for Dash", ["dash school"]), user("Tomato soil again", ["garden"])] },
  ];
  const { of } = labelTopics(history, embed);
  const [dash, garden] = [of.get("new#0")![0], of.get("new#1")![0]];
  assert.deepEqual(of.get("old#0"), [dash]);
  assert.deepEqual(of.get("old#2"), [garden], "joins through the reply it answers");
  assert.equal(of.has("old#3"), false, "nothing close enough: no label, no new topic");
});

test("a short reply keeps the labels of the turn before it, only within its session", () => {
  const history = [
    { id: "a", turns: [user("My garden tomato soil, and Dash homework", ["garden", "dash school"]), says("Sure."), user("yeah go")] },
    { id: "b", turns: [user("ok")] },
  ];
  const { of } = labelTopics(history, embed);
  assert.deepEqual(of.get("a#2"), of.get("a#0"));
  assert.equal(of.get("a#0")!.length, 2, "several names, several labels");
  assert.equal(of.has("b#0"), false);
});

test("with stay on, an unnamed turn keeps the topic before it unless another clearly wins", () => {
  const history = [
    { id: "g", turns: [user("Tomato soil for the garden", ["garden"])] },
    // Mostly about the garden by words, but it follows a Dash turn.
    { id: "a", turns: [user("Dash school homework", ["dash school"]), user("homework tomato tomato")] },
  ];
  const dash = labelTopics(history, embed).of.get("a#0")![0];
  const garden = labelTopics(history, embed).of.get("g#0")![0];
  assert.deepEqual(labelTopics(history, embed).of.get("a#1"), [garden], "off: closest topic wins");
  assert.deepEqual(labelTopics(history, embed, { stay: 0.5 }).of.get("a#1"), [dash], "garden wins by 0.45, not enough");
  assert.deepEqual(labelTopics(history, embed, { stay: 0.3 }).of.get("a#1"), [garden], "0.45 clears a 0.3 margin");
});
