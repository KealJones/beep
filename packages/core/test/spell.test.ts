import { test } from "node:test";
import assert from "node:assert/strict";
import { buildPacket, PROFILES, spellGuesses, wordCounts } from "../src/index.ts";
import { filler } from "./fixtures.ts";

const counts = wordCounts([
  "what should we do about the sister thing, what a week",
  "my sister moved, different city, totally different vibe",
  "Keal here, yo yo, siblings siblings",
]);
const guess = (m: string) => Object.fromEntries(spellGuesses(m, counts).map((g) => [g.typed, g.meant]));

test("spelling guesses come from the history's own words", () => {
  // Typing too fast: same letters, another order, beats "want"-style one-letter changes.
  assert.equal(guess("waht happened")["waht"], "what");
  // Same sound.
  assert.equal(guess("my sistr")["sistr"], "sister");
  assert.equal(guess("sibblings?")["sibblings"], "siblings");
  // A sound one step off.
  assert.equal(guess("a dinfrint plan")["dinfrint"], "different");
  // Stretched words.
  assert.equal(guess("yoooooo")["yoooooo"], "yo");
  // A word the history uses is never touched, however it sounds.
  assert.equal(guess("keal said")["keal"], undefined);
  // Nothing close: no guess. Gibberish that only sounds near a word ("zyxwv", "six") isn't close.
  assert.deepEqual(guess("photosynthesis"), {});
  assert.deepEqual(spellGuesses("zyxwv qwertyuiop", wordCounts(["six six weight weight"])), []);
});

test("the packet searches the guess next to the word as typed, and says what it guessed", () => {
  const history = [...filler, { id: "gift", date: "2026/03/08 (Sun) 18:00", turns: [{ role: "user" as const, content: "I bought my sister a necklace, my sister loves it" }, { role: "assistant" as const, content: "She'll love it." }] }];
  const message = "what did I get my sistr?";
  const off = buildPacket({ history, message, profile: { ...PROFILES.claude, spellGuess: false } });
  const on = buildPacket({ history, message, profile: PROFILES.claude });
  assert.doesNotMatch(off.text, /necklace/);
  assert.match(on.text, /Spelling guesses, searched alongside the words as typed: "sistr" as "sister"\./);
  assert.match(on.text, /necklace/);
});
