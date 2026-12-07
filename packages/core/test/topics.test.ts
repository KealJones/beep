import assert from "node:assert/strict";
import test from "node:test";
import { messagePrompt, parseTopic, PROFILES, splitTopics, STATUS_NOTE, topicList, topicSystem, topicTree, TOPICS_NOTE, turnId, welcomeBack, type Profile, type Session, type TopicTree } from "../src/index.ts";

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
  // The note's placeholder, copied by a small model, isn't a topic; a real one beside it still is.
  assert.equal(parseTopic("area / thread"), undefined);
  assert.deepEqual(splitTopics("Done.\n<topics>area / thread: beep / index.html; beep / roller machine</topics>").topics, ["beep / roller machine"]);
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
  session.turns.forEach((t, i) => (t.id = turnId(new Date(at(1) + i * 1000), "aaaa")));
  // The mark names the chat's last turn when it was made.
  const done = { topic: "beep / topic sidebar", done: true, at: at(1) + 3600_000, turn: session.turns[1]!.id };
  assert.equal(find(topicTree(history, { embed, now: at(1), marks: [done] }), "beep", "topic sidebar")!.state, "archived");
  // A look-alike name in the mark finds the same thread.
  assert.equal(find(topicTree(history, { embed, now: at(1), marks: [{ ...done, topic: "beep / topic sidebar ui" }] }), "beep", "topic sidebar")!.state, "archived");
  // Mentioned again in a turn written after the mark (its day's time is no later than the mark's): active.
  session.turns.push({ role: "user", content: "more", topics: ["beep / topic sidebar"], id: turnId(new Date(at(1) + 5000), "aaab") }, { role: "assistant", content: "ok" });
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
  assert.equal(on.prompt.system, `S\n\n${TOPICS_NOTE} ${STATUS_NOTE}`);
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

test("a status after a colon rides on the topics line, keeps its case, and comes off with the rest", () => {
  assert.deepEqual(splitTopics("Merged.\n<topics>Beep / Nested Topics: PR #28 open,  merge threshold under test; tilde / kernel crash [done]: fixed in v2; garden / soil: waiting on the soil test [done]</topics>"), {
    reply: "Merged.",
    topics: ["beep / nested topics: PR #28 open, merge threshold under test", "tilde / kernel crash [done]: fixed in v2", "garden / soil [done]: waiting on the soil test"],
  });
  assert.deepEqual(parseTopic("beep / docs:"), { area: "beep", thread: "docs", done: false }, "an empty status is none");
  assert.deepEqual(parseTopic("beep / docs: see a/b"), { area: "beep", thread: "docs", done: false, status: "see a/b" }, "a slash in the status stays in it");
  assert.equal(parseTopic(`beep / docs: ${"x".repeat(300)}`)!.status!.length, 160);
  // The duplicate check is by name, so a second status for the same thread doesn't add a fourth topic.
  assert.deepEqual(splitTopics("x <topics>a / b: one; a / b: two</topics>").topics, ["a / b: one"]);
});

test("each thread keeps its status lines in order with their turns, and the newest wins", () => {
  const history = [
    day(1, ["beep / topic sidebar: sketching the layout"]),
    day(2, ["beep / sidebar topic: PR #28 open"], ["garden / tomato soil"]),
    day(3, ["beep / topic sidebar"]),
  ];
  const t = find(topicTree(history, { embed }), "beep", "topic sidebar")!;
  assert.equal(t.status, "PR #28 open", "a later mention with no status keeps the last one");
  assert.deepEqual(t.statuses, [
    { text: "sketching the layout", ref: { sessionId: history[0]!.id, turn: 0 }, at: at(1) },
    { text: "PR #28 open", ref: { sessionId: history[1]!.id, turn: 0 }, at: at(2) },
  ]);
  const g = find(topicTree(history, { embed }), "garden", "tomato soil")!;
  assert.equal(g.status, undefined);
  assert.deepEqual(g.statuses, []);
});

test("the status note goes with the topics note only on profiles with status lines", () => {
  assert.equal(topicSystem("S", PROFILES.claude), `S\n\n${TOPICS_NOTE} ${STATUS_NOTE}`);
  assert.equal(topicSystem("S", { topics: true }), `S\n\n${TOPICS_NOTE}`);
  assert.equal(topicSystem("S", PROFILES.smallLocal as Profile), "S");
});

const HOUR = 3_600_000;

test("welcome back names the newest active threads, counts the rest, and picks one quiet thread that isn't done", () => {
  const history = [
    day(1, ["garden / tomato soil: waiting on the soil test"]),
    day(2, ["tilde / kernel crash [done]: fixed"]),
    day(15, ["beep / docs: plan rewritten"], ["beep / evals"]),
    day(16, ["tilde / webgpu port: shaders compile"], ["beep / topic sidebar: PR #28 open"]),
  ];
  const tree = topicTree(history, { embed, now: at(17) });
  const w = welcomeBack(tree, at(17), { lastAt: at(16) })!;
  assert.deepEqual(w.threads.map((t) => t.name), ["topic sidebar", "webgpu port", "evals"], "newest first; same day, the later turn first");
  assert.equal(w.others, 1);
  assert.equal(w.wildcard!.name, "tomato soil", "quiet and open; the done thread is never one");
  assert.equal(w.hours, 24);
  assert.equal(
    w.text,
    [
      "Welcome back: the user's last message was 24 hours ago. You may open with a short, friendly catch-up, a line or two like a friend would say it, not a list or a dashboard, then answer what they said.",
      "Where things stand, most recent first:",
      "- beep / topic sidebar: PR #28 open",
      "- tilde / webgpu port: shaders compile",
      "- beep / evals (no status yet)",
      'Plus 1 other active thread: don\'t name it, fold it into something like "plus a couple other things".',
      "An older thread still open: garden / tomato soil: waiting on the soil test. Bring it back only if it fits what the user just said, with a fresh angle, not a reminder or a nag.",
    ].join("\n"),
  );
  assert.equal(welcomeBack(tree, at(17), { lastAt: at(17) - 7 * HOUR }), undefined, "under the gap");
  assert.ok(welcomeBack(tree, at(17), { lastAt: at(17) - 7 * HOUR, gapHours: 6 }), "the gap is a setting");
  assert.equal(welcomeBack(topicTree([day(1)], { now: at(5) }), at(5), { lastAt: at(1) }), undefined, "nothing open, no note");
});

test("the wildcard rotates through the quiet threads in a fixed order and never comes twice in a row", () => {
  const history = [day(1, ["garden / tomato soil"]), day(2, ["house / gutters"]), day(3, ["car / brakes"]), day(20, ["beep / docs"])];
  const tree = topicTree(history, { embed, now: at(21) });
  const pick = (previous?: string) => welcomeBack(tree, at(21), { lastAt: at(20), previous })!.wildcard?.id;
  const seen = [pick()];
  for (let i = 0; i < 4; i++) seen.push(pick(seen.at(-1)));
  assert.deepEqual(seen, ["car / brakes", "house / gutters", "garden / tomato soil", "car / brakes", "house / gutters"], "most recently mentioned first, wrapping around");
  assert.equal(pick("gone / thread"), seen[0], "a previous pick that's no longer quiet starts the order over");
  // With one quiet thread, it isn't brought back twice in a row.
  const one = topicTree([day(1, ["garden / tomato soil"]), day(20, ["beep / docs"])], { embed, now: at(21) });
  const only = welcomeBack(one, at(21), { lastAt: at(20) })!.wildcard!;
  assert.equal(welcomeBack(one, at(21), { lastAt: at(20), previous: only.id })!.wildcard, undefined);
});

test("messagePrompt adds the welcome back to the packet after a long gap, only when asked, and only with status lines", () => {
  const history = [day(1, ["garden / tomato soil: waiting on the soil test"]), day(10, ["beep / docs: plan rewritten"])];
  const input = { system: "S", history, message: "hey, I'm back", profile: PROFILES.claude, embed };
  const back = messagePrompt({ ...input, topics: { now: at(12), welcome: {} } });
  assert.match(back.block, /\n\nWelcome back: the user's last message was 2 days ago\.[\s\S]*- beep \/ docs: plan rewritten\nAn older thread still open: garden \/ tomato soil: waiting on the soil test\./);
  assert.equal(back.welcome!.wildcard!.name, "tomato soil");
  assert.match(String(back.prompt.messages[0]!.content), /Welcome back/);
  assert.equal(messagePrompt({ ...input, topics: { now: at(12) } }).welcome, undefined, "not asked for: side threads don't ask");
  assert.equal(messagePrompt({ ...input, topics: { now: at(10) + 2 * HOUR, welcome: {} } }).welcome, undefined, "the gap defaults to the newest session's time");
  assert.ok(messagePrompt({ ...input, topics: { now: at(10) + 2 * HOUR, welcome: { lastAt: at(9) } } }).welcome, "the caller's last message time wins");
  assert.equal(messagePrompt({ ...input, profile: { ...PROFILES.claude, statuses: false }, topics: { now: at(12), welcome: {} } }).welcome, undefined);
  assert.doesNotMatch(messagePrompt({ ...input, profile: PROFILES.smallLocal, topics: { now: at(12), welcome: {} } }).sent, /Welcome back/);
});

test("with status lines on, the topic list shows each live thread's current status, cut short, under the same caps", () => {
  const long = "waiting on review from two people and a CI rerun after the flaky test is fixed";
  const history = [day(1, ["garden / tomato soil: soil test sent"]), day(29, ["beep / topic sidebar: PR #28 open"]), day(30, ["beep / packet tools: " + long], ["beep / docs"])];
  const tree = topicTree(history, { embed, now: at(31) });
  assert.equal(
    topicList(tree, {}, true),
    "Topic list (area / thread):\nRecent: beep / docs; beep / packet tools: waiting on review from two people and a CI rerun after the…; beep / topic sidebar: PR #28 open\nOther areas: garden",
    "archived threads stay out with their statuses",
  );
  assert.equal(topicList(tree, { threads: 1 }, true), "Topic list (area / thread):\nRecent: beep / docs\nOther areas: garden");
  assert.doesNotMatch(topicList(tree), /PR #28/, "off without statuses");
  // messagePrompt follows the profile, so the evals' packet arm gets the same list.
  const input = { system: "S", history, message: "and the sidebar?", embed, topics: { now: at(31) } };
  assert.match(messagePrompt({ ...input, profile: PROFILES.claude }).block, /beep \/ topic sidebar: PR #28 open/);
  assert.doesNotMatch(messagePrompt({ ...input, profile: { ...PROFILES.claude, statuses: false } }).block, /PR #28 open/);
});

test("a < in a status doesn't leak the hidden line: it's read from the last <topics>", () => {
  assert.deepEqual(splitTopics("Fast now.\n<topics>tilde / perf: p95 < 50ms now</topics>"), { reply: "Fast now.", topics: ["tilde / perf: p95 < 50ms now"] });
  assert.deepEqual(splitTopics("The <topics> line is hidden.\n<topics>tilde / perf: a<b; beep / docs</topics>"), { reply: "The <topics> line is hidden.", topics: ["tilde / perf: a<b", "beep / docs"] });
  assert.deepEqual(splitTopics("Cut off\n<topics>tilde / perf: p95 < 5"), { reply: "Cut off" });
});

test("a semicolon inside a status stays in it instead of making a junk area", () => {
  assert.deepEqual(splitTopics("Done.\n<topics>beep / docs: plan done; next is evals</topics>").topics, ["beep / docs: plan done; next is evals"]);
  assert.deepEqual(splitTopics("Done.\n<topics>beep / docs: plan done; next: evals; garden / soil: tested</topics>").topics, ["beep / docs: plan done; next: evals", "garden / soil: tested"]);
  // With no status before it, a bare piece is still an area's general thread.
  assert.deepEqual(splitTopics("x <topics>beep / docs; garden</topics>").topics, ["beep / docs", "garden / general"]);
  assert.deepEqual(splitTopics("x <topics>beep / docs:; garden</topics>").topics, ["beep / docs", "garden / general"]);
});

test("splitTopics also takes off a topic line written without its tags", () => {
  const reply = "Stick with Astro and Stripe links.\n\nkiln-and-co / shop platform choice: staying on Astro with Stripe links, Shopify rejected for fees";
  assert.deepEqual(splitTopics(reply), { reply: "Stick with Astro and Stripe links.", topics: ["kiln-and-co / shop platform choice: staying on Astro with Stripe links, Shopify rejected for fees"] });
  assert.equal(splitTopics("Done.\n\nbeep / demo; tilde / kernel crash [done]").topics?.length, 2);
  // A real last line that merely has a slash stays.
  for (const ok of ["Pick one.\n\nYes / No?", "Sizes:\n\nsmall / medium / large", "Here.\n\nSee https://a.com/b", "One line / no blank line before"]) assert.equal(splitTopics(ok).reply, ok);
});

test("a bare topics line whose status has a semicolon comes off whole, as one name", () => {
  const r = splitTopics("Want me to go ahead?\n\nkiln-and-co / dark mode header: light logo loads, dark logo broken; proposed inlining logo, awaiting go-ahead");
  assert.equal(r.reply, "Want me to go ahead?");
  assert.equal(r.topics?.length, 1);
  assert.match(r.topics![0]!, /^kiln-and-co \/ dark mode header/);
});

test("an echo of the topic list after the topics line goes with it; real text after it stays", () => {
  const r = splitTopics("Here's the project.\n\n<topics>kiln-and-co / dark mode header: export project zip</topics>\nkiln-and-co / dark mode header: light logo loads, dark logo broken; checking which logo mar… — wait");
  assert.equal(r.reply, "Here's the project.");
  assert.deepEqual(r.topics?.length, 1);
  const kept = splitTopics("Done.\n<topics>shop / site</topics>\nOne more thing: the logo is fixed.");
  assert.equal(kept.reply, "Done.\n\nOne more thing: the logo is fixed.");
  assert.equal(kept.topics?.length, 1);
});
