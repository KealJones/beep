// The sequence section on made-up chats: a few stories whose events are planted in a known order across many sessions,
// with unrelated chats between them and some events worded unlike the question. It runs the real packet code with the
// shipped claude profile and the real meaning model, so it checks what every entry point does. No model calls.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { buildPacket, fileEmbedder, passageKey, PROFILES, SEQUENCE, SEQUENCE_SPAN, sequenceScore, type Session } from "../src/index.ts";
import { filler } from "./fixtures.ts";

const dir = new URL("../../../evals/data/models/potion-base-8M/", import.meta.url);
const ready = existsSync(new URL("model.safetensors", dir));
// CI fetches the model (evals/scripts/fetch-embedders.sh), so there a missing model fails rather than skips.
const skip = !ready && !process.env.CI ? "run evals/scripts/fetch-embedders.sh for the meaning model" : false;
const embed = () => fileEmbedder(readFileSync(new URL("tokenizer.json", dir)), readFileSync(new URL("model.safetensors", dir)));
const profile = PROFILES.claude;

interface Story {
  /** The planted user turns, in the order they happen. */
  events: string[];
  ordering: string[];
  other: string[];
}

const stories: Story[] = [
  {
    events: [
      "ok i finally bought a guitar, a cheap yamaha acoustic from the pawn shop",
      "my fingertips are killing me from practicing guitar chords every night",
      "I can finally play the F barre chord without it buzzing!!",
      "signed up to play two songs on guitar at the open mic at the coffee place friday",
      "the drummer from work asked me to join his band as the rhythm guitar player",
    ],
    ordering: [
      "What order did my guitar milestones happen in?",
      "Walk me through how my guitar playing progressed, from the start to now.",
      "Put my guitar stuff in order from earliest to latest.",
    ],
    other: ["What guitar did I buy?", "Any tips for sore fingertips from guitar?", "What songs should I play at an open mic?"],
  },
  {
    events: [
      "thinking about getting a dog, maybe a rescue beagle, the apartment allows pets now",
      "we met a 2 year old beagle mix at the shelter today, her name is biscuit",
      "adoption papers are signed, we bring the beagle home saturday",
      "the beagle chewed through the couch cushion while we were at work lol",
      "started puppy training classes, biscuit the beagle already knows sit and stay",
    ],
    ordering: ["In what sequence did things happen with getting the beagle?", "In what order did things happen after we decided on the beagle?"],
    other: ["What's a good chew toy for a beagle?", "What did you recommend for crate training a dog?", "How old is the beagle?"],
  },
];

// Events go one per session, spread out, with unrelated chats between: the filler fixtures, re-dated in between.
function chat(story: Story, day0: number): Session[] {
  const out: Session[] = [];
  let day = day0;
  const date = () => `2026/0${Math.floor(day / 28) + 4}/${String((day % 28) + 1).padStart(2, "0")} (Mon) 10:00`;
  story.events.forEach((event, i) => {
    for (const f of filler.slice(i % 3, (i % 3) + 2)) {
      out.push({ ...f, id: `${f.id}-${day}`, date: date() });
      day += 2;
    }
    out.push({ id: `event-${day}`, date: date(), turns: [{ role: "user", content: event }, { role: "assistant", content: "Nice, thanks for telling me." }] });
    day += 3;
  });
  return out;
}

test("the meaning detector reads ordering questions as ordering and other questions about the same things as not", { skip }, () => {
  const e = embed();
  for (const s of stories) {
    for (const q of s.ordering) assert.ok(sequenceScore(q, e) >= profile.sequence!.floor, `should fire: ${q} (${sequenceScore(q, e).toFixed(3)})`);
    for (const q of s.other) assert.ok(sequenceScore(q, e) < profile.sequence!.floor, `should not fire: ${q} (${sequenceScore(q, e).toFixed(3)})`);
  }
});

test("an ordering question gets the first and last planted events and the stretch between them to read", { skip }, () => {
  const e = embed();
  for (const s of stories) {
    const history = chat(s, 0);
    const ids = history.flatMap((h, i) => (h.id.startsWith("event-") ? [passageKey(h.id, 0, history[i]!.turns[0])] : []));
    for (const message of s.ordering) {
      const p = buildPacket({ history, message, profile, embed: e, now: new Date("2026/12/01") });
      assert.ok(p.text.includes(SEQUENCE), `no sequence section for: ${message}`);
      // Only the two ends are listed, and the span line names exactly them, so reading from one to the other covers
      // every event, including one worded too unlike the question to be found itself.
      assert.deepEqual(p.sequence.map((x) => x.id), [ids[0], ids.at(-1)], `wrong ends for: ${message}`);
      const section = p.text.slice(p.text.indexOf(SEQUENCE));
      assert.ok(section.indexOf(`[${ids[0]}]`) < section.indexOf(`[${ids.at(-1)}]`), `ends out of order for: ${message}`);
      assert.ok(section.includes(SEQUENCE_SPAN(ids[0]!, ids.at(-1)!)), `wrong span for: ${message}`);
    }
  }
});

test("without the search tool, an ordering question gets the planted events listed in chat order", { skip }, () => {
  const e = embed();
  const noTools = { ...profile, maxToolRounds: 0 };
  for (const s of stories) {
    const history = chat(s, 0);
    const ids = history.flatMap((h, i) => (h.id.startsWith("event-") ? [passageKey(h.id, 0, history[i]!.turns[0])] : []));
    for (const message of s.ordering) {
      const p = buildPacket({ history, message, profile: noTools, embed: e, now: new Date("2026/12/01") });
      assert.ok(p.text.includes(SEQUENCE), `no sequence section for: ${message}`);
      const listed = p.sequence.map((x) => x.id);
      const section = p.text.slice(p.text.indexOf(SEQUENCE));
      assert.ok(section.includes(SEQUENCE_SPAN(ids[0]!, ids.at(-1)!, false)), `wrong span for: ${message}`);
      // The planted events that are listed come in the order they happened, in the entries and in the text.
      const at = ids.map((id) => listed.indexOf(id)).filter((i) => i >= 0);
      assert.deepEqual([...at].sort((a, b) => a - b), at, `events out of order for: ${message}`);
      const shown = listed.map((id) => section.indexOf(`[${id}]`));
      assert.ok(shown.every((i, n) => i > (shown[n - 1] ?? -1)), `lines out of chat order for: ${message}`);
      // Most of them are listed, not just the two ends.
      assert.ok(at.length >= ids.length - 1, `only ${at.length} of ${ids.length} events listed for: ${message}`);
    }
  }
});

test("other questions about the same things get no sequence section", { skip }, () => {
  const e = embed();
  for (const s of stories) {
    const history = chat(s, 0);
    for (const message of s.other) {
      const p = buildPacket({ history, message, profile, embed: e, now: new Date("2026/12/01") });
      assert.ok(!p.text.includes(SEQUENCE), `sequence section for: ${message}`);
      assert.equal(p.sequence.length, 0);
    }
  }
});

test("without a meaning model there is no sequence section", () => {
  const p = buildPacket({ history: chat(stories[0]!, 0), message: stories[0]!.ordering[0]!, profile });
  assert.ok(!p.text.includes(SEQUENCE));
});
