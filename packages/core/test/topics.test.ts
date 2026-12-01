import assert from "node:assert/strict";
import test from "node:test";
import { messagePrompt, parseTopic, PROFILES, splitTopics, topicList, topicTree, TOPICS_NOTE, type Session, type TopicTree } from "../src/index.ts";

// A fake embedder with one axis per subject: a name points along each subject as often as it uses its words.
const AXES = [/beep|packet|topic/g, /tilde|gpu|kernel/g, /garden|tomato|soil/g, /sidebar|ui/g, /crash|bug/g];
const embed = (text: string) => {
  const v = new Float32Array(AXES.map((re) => text.toLowerCase().match(re)?.length ?? 0));
  const n = Math.hypot(...v) || 1;
  return v.map((x) => x / n);
};
const DAY = 86_400_000;
const at = (d: number) => new Date(2026, 10, d).getTime();
const day = (d: number, ...turns: (string[] | undefined)[]): Session => {
  const id = `2026/11/${String(d).padStart(2, "0")} (x)`;
  return { id, date: id, turns: turns.flatMap((topics, i) => [{ role: "user" as const, content: `message ${i}`, ...(topics && { topics }) }, { role: "assistant" as const, content: "ok" }]) };
};
const areaOf = (tree: TopicTree, area: string) => tree.areas.find((x) => x.names.includes(area));
const find = (tree: TopicTree, area: string, thread: string) => areaOf(tree, area)?.threads.find((t) => t.names.includes(thread));

test("splitTopics takes the hidden line off the end and keeps up to three clean area / thread names", () => {
  assert.deepEqual(splitTopics("Sure, done.\n\n<topics>Beep / Nested Topics; tilde / kernel crash [done];beep / nested topics; garden; a / b</topics>\n"), {
    reply: "Sure, done.",
    topics: ["beep / nested topics", "tilde / kernel crash [done]", "garden / general"],
  });
  assert.deepEqual(splitTopics("No line here."), { reply: "No line here." });
  assert.deepEqual(splitTopics("Mentions <topics>x</topics> mid-reply, then more."), { reply: "Mentions <topics>x</topics> mid-reply, then more." });
  // A <topics> named earlier in the reply isn't swallowed with the real line.
  assert.deepEqual(splitTopics("The <topics> line is hidden.\n<topics>beep / docs</topics>"), { reply: "The <topics> line is hidden.", topics: ["beep / docs"] });
  assert.deepEqual(splitTopics("Empty.<topics> ; </topics>"), { reply: "Empty." });
  assert.deepEqual(splitTopics("Cut off mid-line\n<topics>beep / nes"), { reply: "Cut off mid-line" }, "an unclosed line still comes off");
  assert.deepEqual(splitTopics("x <topics>a / b / c</topics>"), { reply: "x", topics: ["a / b c"] });
});

test("splitTopics strips a line cut inside either tag, wrapped in backticks, or followed by punctuation", () => {
  assert.deepEqual(splitTopics("Sure.\n<topics>beep / x</topi"), { reply: "Sure.", topics: ["beep / x"] }, "cut inside the closing tag");
  assert.deepEqual(splitTopics("Sure.\n<topics>beep / x<"), { reply: "Sure.", topics: ["beep / x"] });
  assert.deepEqual(splitTopics("Sure.\n<topi"), { reply: "Sure." }, "cut inside the opening tag");
  assert.deepEqual(splitTopics("Sure.\n<t"), { reply: "Sure." });
  assert.deepEqual(splitTopics("Sure.\n`<topics>beep / x</topics>`"), { reply: "Sure.", topics: ["beep / x"] }, "backticks");
  assert.deepEqual(splitTopics("Sure.\n<topics>beep / x</topics>."), { reply: "Sure.", topics: ["beep / x"] }, "trailing period");
  // A code block just before the line keeps its fence.
  assert.deepEqual(splitTopics("```\ncode\n```\n<topics>beep / x</topics>"), { reply: "```\ncode\n```", topics: ["beep / x"] });
  assert.deepEqual(splitTopics("Use a <table> here"), { reply: "Use a <table> here" });
});

test("parseTopic and topicTree shrug off non-strings and bad topic lists instead of throwing", () => {
  for (const bad of [7, null, undefined, { a: 1 }, ["x"]]) assert.equal(parseTopic(bad), undefined);
  const history = [{ id: "2026/11/01 (x)", turns: [{ role: "user" as const, content: "m", topics: [7, "beep / docs", null] as unknown as string[] }, { role: "user" as const, content: "n", topics: "beep / docs" as unknown as string[] }] }];
  const tree = topicTree(history);
  assert.equal(tree.areas.length, 1);
  assert.equal(tree.areas[0]!.threads[0]!.turns.length, 1);
  assert.doesNotThrow(() => messagePrompt({ system: "S", history, message: "hi", profile: PROFILES.claude }));
});

test("the last mention is the newest by time, wherever its session sits; a side-thread turn counts from its own day", () => {
  // Callers put side-thread sessions after the whole main chat.
  const main = day(30, ["beep / nested topics"]);
  const side: Session = { id: "2026/11/10 (x) · side thread", date: "2026/11/10 (x)", turns: [{ role: "user", content: "old", topics: ["beep / nested topics"] }] };
  let t = find(topicTree([main, side], { now: at(30) }), "beep", "nested topics")!;
  assert.deepEqual([t.state, t.lastAt], ["active", at(30)]);
  assert.deepEqual(t.turns, [{ sessionId: side.id, turn: 0 }, { sessionId: main.id, turn: 0 }], "oldest first by time");
  // [done] today in the main chat wins over the older side-thread mention.
  t = find(topicTree([day(30, ["beep / nested topics [done]"]), side], { now: at(30) }), "beep", "nested topics")!;
  assert.deepEqual([t.state, t.done], ["archived", true]);
  // A side thread started on the 1st and talked in today counts as today.
  const started: Session = { id: "2026/11/01 (x) · side thread", date: "2026/11/01 (x)", turns: [{ role: "user", content: "now", topics: ["garden / soil"], date: "2026/11/30 (x)" }] };
  t = find(topicTree([main, started], { now: at(30) }), "garden", "soil")!;
  assert.deepEqual([t.state, t.lastAt], ["active", at(30)]);
});

test("look-alike names merge within an area, and areas merge the same way; a thread shows the name used most", () => {
  const history = [
    day(1, ["beep / topic sidebar"], ["tilde / kernel crash"]),
    day(2, ["beep packet / topic sidebar ui"], ["beep / topic sidebar"]),
    day(3, ["tilde / gpu kernel crash bug"]),
  ];
  const tree = topicTree(history, { embed, now: at(3) });
  assert.equal(tree.areas.length, 2, "'beep packet' reads as 'beep'");
  const beep = areaOf(tree, "beep")!;
  assert.deepEqual(beep.names, ["beep", "beep packet"]);
  assert.equal(beep.threads.length, 1);
  assert.equal(beep.threads[0]!.name, "topic sidebar");
  assert.equal(beep.threads[0]!.id, "beep / topic sidebar");
  assert.equal(beep.threads[0]!.turns.length, 3);
  // Newest first: tilde was named last.
  assert.equal(tree.areas[0]!.name, "tilde");
  assert.equal(tree.byTurn.get(`${history[1]!.id}#0`)![0], beep.threads[0]);
});

test("without an embedder only exact names merge, and a thread name never merges across areas", () => {
  const history = [day(1, ["beep / general"], ["garden / general"], ["beep / topic sidebar"], ["beep packet / topic sidebar"])];
  const tree = topicTree(history, { now: at(1) });
  assert.equal(tree.areas.length, 3);
  assert.equal(areaOf(tree, "beep")!.threads.length, 2);
  assert.notEqual(find(tree, "beep", "general"), find(tree, "garden", "general"));
});

test("threads go active, quiet, then archived by days since the last mention; an area fades when all its threads have", () => {
  const history = [day(1, ["garden / tomato soil"]), day(20, ["beep / topic sidebar"]), day(28, ["beep / packet tools"])];
  const tree = topicTree(history, { embed, now: at(32) });
  assert.equal(find(tree, "beep", "packet tools")!.state, "active");
  assert.equal(find(tree, "beep", "topic sidebar")!.state, "quiet");
  assert.equal(find(tree, "garden", "tomato soil")!.state, "archived");
  assert.equal(areaOf(tree, "beep")!.state, "active");
  assert.equal(areaOf(tree, "garden")!.state, "archived");
  // The thresholds are settings.
  const strict = topicTree(history, { embed, now: at(32), settings: { quietDays: 1, archiveDays: 5 } });
  assert.equal(find(strict, "beep", "packet tools")!.state, "quiet");
  assert.equal(find(strict, "beep", "topic sidebar")!.state, "archived");
  // With no time given, states are judged at the newest session's date.
  assert.equal(find(topicTree(history, { embed }), "beep", "packet tools")!.state, "active");
});

test("[done] from the model archives a thread at once, and mentioning it again brings it back", () => {
  const done = [day(1, ["beep / topic sidebar"]), day(2, ["beep / topic sidebar [done]"])];
  const t = find(topicTree(done, { embed, now: at(2) }), "beep", "topic sidebar")!;
  assert.deepEqual([t.state, t.done], ["archived", true]);
  assert.equal(areaOf(topicTree(done, { embed, now: at(2) }), "beep")!.state, "archived");
  const back = find(topicTree([...done, day(3, ["beep / topic sidebar ui"])], { embed, now: at(3) }), "beep", "topic sidebar")!;
  assert.deepEqual([back.state, back.done], ["active", false]);
});

test("a user's done mark archives a thread until a later mention; a reopen makes it active from then", () => {
  const history = [day(1, ["beep / topic sidebar"])];
  const session = history[0]!;
  const done = { topic: "beep / topic sidebar", done: true, at: at(1) + 3600_000, sessionId: session.id, turns: 2 };
  assert.equal(find(topicTree(history, { embed, now: at(1), marks: [done] }), "beep", "topic sidebar")!.state, "archived");
  // A look-alike name in the mark finds the same thread.
  assert.equal(find(topicTree(history, { embed, now: at(1), marks: [{ ...done, topic: "beep / topic sidebar ui" }] }), "beep", "topic sidebar")!.state, "archived");
  // Mentioned again later the same day, in the same session: after the mark, so active.
  session.turns.push({ role: "user", content: "more", topics: ["beep / topic sidebar"] }, { role: "assistant", content: "ok" });
  assert.equal(find(topicTree(history, { embed, now: at(1), marks: [done] }), "beep", "topic sidebar")!.state, "active");
  // A reopen weeks later counts from the reopen, not the last mention.
  const old = [day(1, ["beep / topic sidebar [done]"])];
  const reopen = { topic: "beep / topic sidebar", done: false, at: at(40) };
  const t = find(topicTree(old, { embed, now: at(41), marks: [reopen] }), "beep", "topic sidebar")!;
  assert.deepEqual([t.state, t.done, t.lastAt], ["active", false, at(40)]);
  assert.equal(find(topicTree(old, { embed, now: at(41) }), "beep", "topic sidebar")!.state, "archived");
  // Of two marks, the newest wins.
  assert.equal(find(topicTree(old, { embed, now: at(41), marks: [reopen, { ...reopen, done: true, at: at(39) }] }), "beep", "topic sidebar")!.state, "active");
});

test("the topic list names live threads newest first, other areas after, archived threads left out, and is capped", () => {
  const history = [day(1, ["garden / tomato soil"]), day(29, ["beep / topic sidebar"], ["tilde / kernel crash [done]"]), day(30, ["beep / packet tools"])];
  const tree = topicTree(history, { embed, now: at(31) });
  assert.equal(topicList(tree), "Topic list (area / thread):\nRecent: beep / packet tools; beep / topic sidebar\nOther areas: tilde, garden");
  assert.equal(topicList(tree, { threads: 1, areas: 1 }), "Topic list (area / thread):\nRecent: beep / packet tools\nOther areas: tilde");
  assert.equal(topicList(topicTree([day(1)])), "");
});

test("messagePrompt adds the topics note to the system prompt and the topic list to the packet, on profiles that name topics", () => {
  const history = [day(1, ["beep / topic sidebar"]), { ...day(2), turns: [{ role: "user" as const, content: "the topic sidebar again", topics: ["beep / topic sidebar"] }, { role: "assistant" as const, content: "ok" }] }];
  const input = { system: "S", history, message: "and the sidebar?", currentSessionId: history[1]!.id, embed, topics: { now: at(2) } };
  const on = messagePrompt({ ...input, profile: PROFILES.claude });
  assert.equal(on.prompt.system, `S\n\n${TOPICS_NOTE}`);
  assert.match(String(on.prompt.messages[0]!.content), /^<packet>[\s\S]*Topic list \(area \/ thread\):\nRecent: beep \/ topic sidebar\n<\/packet>$/);
  // Saved turns go out as role and content only: the API refuses the topics field.
  assert.ok(on.prompt.messages.every((m) => !("topics" in m)));
  assert.deepEqual(on.prompt.messages.at(-2), { role: "assistant", content: "ok" });
  const off = messagePrompt({ ...input, profile: PROFILES.smallLocal });
  assert.equal(off.prompt.system, "S");
  assert.doesNotMatch(JSON.stringify(off.prompt.messages), /Topic list/);
});

test("the topic list's time is the caller's: an old thread drops out of it once archived", () => {
  const history = [day(1, ["garden / tomato soil"])];
  const late = messagePrompt({ system: "S", history, message: "hi", profile: PROFILES.claude, topics: { now: at(1) + 40 * DAY } });
  assert.match(late.block, /Other areas: garden$/);
  assert.doesNotMatch(late.block, /Recent:/);
});
