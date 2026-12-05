// Tangent mode on made-up chats with planted links: a rhyme, a two-step word chain, a stuck-then-fixed story in another
// area. Runs the real packet code and the real meaning model, so it checks what every entry point does. No model calls.
// Assertions use the exported constants and the planted turns' IDs, never packet wording.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { buildPacket, fileEmbedder, findTangent, passageKey, PROFILES, rhymeKey, TANGENT, TANGENT_HEAD, type Session, type TangentOptions } from "../src/index.ts";
import { filler } from "./fixtures.ts";

const dir = new URL("../../../evals/data/models/potion-base-8M/", import.meta.url);
const ready = existsSync(new URL("model.safetensors", dir));
// CI fetches the model (evals/scripts/fetch-embedders.sh), so there a missing model fails rather than skips.
const skip = !ready && !process.env.CI ? "run evals/scripts/fetch-embedders.sh for the meaning model" : false;
const embed = ready ? fileEmbedder(readFileSync(new URL("tokenizer.json", dir)), readFileSync(new URL("model.safetensors", dir))) : undefined;

const said = (id: string, date: string, ...lines: string[]): Session => ({
  id,
  date,
  turns: lines.flatMap((content) => [
    { role: "user" as const, content },
    { role: "assistant" as const, content: "Ha, nice. Tell me more about it whenever you want." },
  ]),
});

// Enough everyday chat that common words read as common (word and rhyme links need a couple hundred turns to reach full
// strength), then the planted turns.
const everyday = Array.from({ length: 15 }, (_, k) => filler.map((f) => ({ ...f, id: `${f.id}-${k}` }))).flat();
const planted = {
  rhyme: said("party", "2026/02/01 (Sun) 20:00", "my nephew showed up to the party dressed as catman, a cat superhero he invented, and led a conga line"),
  office: said("office", "2026/02/03 (Tue) 13:00", "a coworker brought a theremin to the office and played the zelda theme on it"),
  games: said("games", "2026/02/20 (Fri) 22:00", "replaying zelda breath of the wild for the fourth time, still finding shrines"),
  game: said(
    "game",
    "2026/02/10 (Tue) 21:00",
    "i kept trying to beat level 3 by rushing in with the biggest gun and it never worked",
    "ok finally beat it, i slowed way down and just played around like it was hopscotch and it clicked",
  ),
};
const history = [...everyday, ...Object.values(planted)];
const idOf = (h: Session[]) => (id: string, i: number) => passageKey(id, i, h.find((s) => s.id === id)?.turns[i]);
const run = (message: string, options: TangentOptions, h: Session[] = history, currentId?: string) => findTangent({ history: h, message, embed: embed!, options, currentId, idOf: idOf(h) });
const at = (s: Session, turn: number) => passageKey(s.id, turn, s.turns[turn]);

test("rhymeKey: words that rhyme share a key, short words get none", () => {
  assert.equal(rhymeKey("batman"), rhymeKey("catman"));
  assert.equal(rhymeKey("conga"), rhymeKey("tonga"));
  assert.notEqual(rhymeKey("batman"), rhymeKey("superman"));
  assert.equal(rhymeKey("cat"), undefined);
});

test("a planted rhyme fires on both dials and lands on the planted turn", { skip }, () => {
  for (const options of [TANGENT.tight, TANGENT.loose]) {
    const t = run("we watched batman last night lol", options);
    assert.ok(t && t.score >= options.floor);
    assert.equal(t.steps[0]!.via, "rhyme");
    assert.deepEqual(t.steps[0]!.words, ["batman", "catman"]);
    assert.equal(t.steps.at(-1)!.id, at(planted.rhyme, 0));
  }
});

test("the loose dial follows a two-link word chain to something far from the message", { skip }, () => {
  const t = run("thinking about getting a theremin, they look so fun", { ...TANGENT.loose, jitter: 0 });
  assert.ok(t);
  assert.equal(t.steps.length, 2);
  assert.deepEqual([t.steps[0]!.via, t.steps[0]!.words, t.steps[0]!.id], ["word", ["theremin"], at(planted.office, 0)]);
  assert.ok([at(planted.games, 0), at(planted.rhyme, 0)].includes(t.steps[1]!.id));
  // Tight takes one link only, and the one-link hop to the office turn reads too close to the message to be a leap.
  const tight = run("thinking about getting a theremin, they look so fun", TANGENT.tight);
  assert.ok(!tight || tight.steps.length === 1);
});

test("stuck the same way in another area brings that story and what fixed it", { skip }, () => {
  const t = run("i keep trying to impress her with fancy expensive dinners and it just isnt working, she seems bored", TANGENT.tight);
  assert.ok(t);
  assert.deepEqual(
    t.steps.map((s) => [s.via, s.id]),
    [
      ["same shape", at(planted.game, 0)],
      ["what fixed it", at(planted.game, 2)],
    ],
  );
});

test("it stays quiet with no strong link", { skip }, () => {
  for (const options of [TANGENT.tight, TANGENT.loose]) {
    for (const message of ["can you recommend a podcast for my commute", "what time is it in tokyo right now", "thanks, that helped"]) assert.equal(run(message, options), undefined, message);
  }
});

test("it stays quiet in a serious conversation, even with a strong link", { skip }, () => {
  const message = "my dad is in the hospital and the doctors think it might be cancer, we watched batman to keep his mind off it";
  for (const options of [TANGENT.tight, TANGENT.loose]) {
    assert.equal(run(message, options), undefined);
    assert.ok(run(message, { ...options, serious: Infinity }), "the link itself is there");
  }
});

test("the cooldown keeps it from firing again right after a turn that cleared the bar", { skip }, () => {
  const now: Session = { id: "now", turns: [{ role: "user", content: "batman again lol" }, { role: "assistant", content: "Ha, which one?" }] };
  const h = [...history, now];
  const message = "thinking about getting a theremin, they look so fun";
  assert.equal(run(message, TANGENT.loose, h, "now"), undefined);
  assert.ok(run(message, { ...TANGENT.loose, cooldown: 0 }, h, "now"));
  // The session's own turns are never a destination: a link to five minutes ago is no leap.
  const live = { ...planted.rhyme, id: "live" };
  assert.equal(run("we watched batman last night lol", { ...TANGENT.tight, cooldown: 0 }, [...everyday, live], "live"), undefined);
  assert.ok(run("we watched batman last night lol", { ...TANGENT.tight, cooldown: 0 }, [...everyday, live]));
});

test("the same message on the same history picks the same tangent, jitter and all", { skip }, () => {
  const a = run("thinking about getting a theremin, they look so fun", TANGENT.loose);
  const b = run("thinking about getting a theremin, they look so fun", TANGENT.loose);
  assert.deepEqual(a, b);
});

test("off in every shipped profile; on, the packet shows the chain with the turn IDs", { skip }, () => {
  const message = "we watched batman last night lol";
  for (const profile of Object.values(PROFILES)) {
    assert.equal("tangent" in profile, false, profile.name);
    const packet = buildPacket({ history, message, profile, embed });
    assert.deepEqual(packet.tangent, []);
    assert.ok(!packet.text.includes(TANGENT_HEAD));
  }
  const packet = buildPacket({ history, message, profile: { ...PROFILES.claude, tangent: TANGENT.tight }, embed });
  assert.ok(packet.text.includes(TANGENT_HEAD));
  assert.equal(packet.tangent[0]!.id, at(planted.rhyme, 0));
  assert.ok(packet.text.includes(`[${at(planted.rhyme, 0)}]`));
  // Without a meaning model there's nothing to judge surprise or seriousness by, so it stays off.
  assert.deepEqual(buildPacket({ history, message, profile: { ...PROFILES.claude, tangent: TANGENT.tight } }).tangent, []);
});
