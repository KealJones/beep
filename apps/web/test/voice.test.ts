import assert from "node:assert/strict";
import { test } from "node:test";
import { canStart, fixWords, interruptNote, markWords, parseVocab, saidMore, sentences, speakable, unmarkWords, VOCAB } from "../src/voice.ts";

test("known mishearings get fixed as whole phrases, and a bare 'get' or 'cocoa' is left alone", () => {
  assert.equal(fixWords("push it to get hub and get the cocoa row voice", VOCAB), "push it to GitHub and get the Kokoro voice");
  assert.equal(fixWords("Get  Commit then n p m, Tilda is fine, hot cocoa", VOCAB), "git commit then npm, Tilde is fine, hot cocoa");
  assert.equal(fixWords("budget hub", VOCAB), "budget hub");
  const mine = { ...VOCAB, ...parseVocab("squiggly → Squiggle\nget hub -> GitHub!\nnonsense line\n") };
  assert.equal(fixWords("open squiggly on get hub", mine), "open Squiggle on GitHub!");
});

test("the model gets what was heard with a hint, and the screen shows the same text fixWords makes", () => {
  const said = "push it to Get Hub, then n p m";
  const marked = markWords(said, VOCAB);
  assert.equal(marked, 'push it to "Get Hub" (commonly mistranscribed; likely "GitHub"), then "n p m" (commonly mistranscribed; likely "npm")');
  assert.equal(unmarkWords(marked), fixWords(said, VOCAB));
  assert.equal(markWords("budget hub", VOCAB), "budget hub");
});

test("replies read aloud lose markdown and links, and split into sentences with tiny ones joined", () => {
  assert.equal(speakable("**Sure!** See [the docs](https://x.y) or https://a.b/c\n- one\n- `two`"), "Sure! See the docs or a link one two");
  assert.deepEqual(sentences("Yes. It's done now. Want more? Okay then, here it is."), ["Yes. It's done now.", "Want more? Okay then, here it is."]);
});

test("a long sentence splits at commas, semicolons and dashes instead of getting cut off", () => {
  const long =
    "So the thing about a Phoenix summer is that it just keeps going, honestly, from May all the way through October; you never really get a break from it unless you drive up north to Flagstaff — which is what we end up doing whenever it gets really unbearable out here, usually in July.";
  const parts = sentences(long);
  assert.ok(parts.length > 1);
  for (const p of parts) assert.ok(p.length <= 210, p);
  assert.equal(parts.join(" "), long);
  assert.deepEqual(sentences("Short, sweet, done."), ["Short, sweet, done."]);
});

test("a call only counts new words as more, not the recognizer rewording what it sent", () => {
  assert.ok(!saidMore("Can you check the weather", "can you check the weather."));
  assert.ok(saidMore("Can you check the weather", "can you check the weather in Phoenix"));
  assert.ok(saidMore("", "hi"));
});

test("talking over a reply notes where it stopped, partway through a sentence", () => {
  const parts = ["The first part is short.", "Then a second sentence with eight words."];
  assert.equal(interruptNote(parts, 1, 0.5), `[The user interrupted while your last reply was being read aloud. They heard up to: "The first part is short. Then a second". The rest wasn't heard.]`);
  assert.match(interruptNote(parts, 0, 0), /before any of it was read aloud/);
  const long = ["one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen."];
  assert.match(interruptNote(long, 1, 0), /heard up to: "…three four .* seventeen\."/);
});

test("reading waits for enough speech that a slow phone never stalls mid-reply", () => {
  assert.ok(canStart(3, 60, 0.5)); // faster than real time: start at once
  assert.ok(!canStart(3, 20, 2)); // twice as slow with 20s left: 3s isn't enough of a head start
  assert.ok(canStart(23, 20, 2));
});
