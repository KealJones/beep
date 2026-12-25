// What ends up in the packet for a given chat and message. These tests read the packet the way
// the model would, by its words, and don't care how it's laid out or built.
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildPacket, pickPointers, PROFILES, searchUnits, type Session } from "../src/index.ts";
import { filler } from "./fixtures.ts";

const chat = (s: Session): Session => s;

const profile = PROFILES.claude;
const packetFor = (history: Session[], message: string, currentSessionId?: string) =>
  buildPacket({ history, message, profile, currentSessionId });

test("a fact said weeks ago comes back for a sloppy question about it", () => {
  const history = [
    ...filler.slice(0, 2),
    chat({
      id: "family",
      date: "2026/03/06 (Fri) 21:15",
      turns: [
        { role: "user", content: "my sister priya just told me shes moving to denver in april, kinda bummed" },
        { role: "assistant", content: "That's a big change. Denver is a short flight from Phoenix, so visits stay easy." },
      ],
    }),
    ...filler.slice(2),
  ];
  const packet = packetFor(history, "wait when is priya moving again");
  assert.match(packet.text, /moving to denver in april/);
  assert.match(packet.text, /2026\/03\/06/, "the date it was said comes with it");
  assert.doesNotMatch(packet.text, /rigatoni/, "an unrelated chat stays out");
});

test("a question asked long ago brings its answer, not just the question", () => {
  const history = [
    ...filler,
    chat({
      id: "vite",
      date: "2026/03/20 (Fri) 11:00",
      turns: [
        { role: "user", content: "what port does vite use by default" },
        { role: "assistant", content: "Vite's dev server defaults to port 5173." },
      ],
    }),
  ];
  assert.match(packetFor(history, "remind me the vite port?").text, /5173/);
});

test("'multiply that by 32' carries the number it refers to", () => {
  const history = [
    ...filler,
    chat({
      id: "math",
      date: "2026/03/21 (Sat) 09:00",
      turns: [
        { role: "user", content: "whats 128 times 4" },
        { role: "assistant", content: "128 × 4 = 512." },
      ],
    }),
  ];
  const packet = packetFor(history, "ok now multiply that by 32", "math");
  assert.match(packet.text, /512/);
  assert.equal(packet.resolution.status, "resolved");
});

test("'multiply it by 32' with no earlier number says it's unsure instead of guessing", () => {
  const history = [...filler, { id: "now", turns: [{ role: "user" as const, content: "hey" }, { role: "assistant" as const, content: "Hey! What's up?" }] }];
  const packet = packetFor(history, "multiply it by 32", "now");
  assert.equal(packet.resolution.status, "unsure");
  assert.match(packet.text, /unclear/i);
});

test("a shot-down answer stays out, and the fix that replaced it comes in", () => {
  const history = [
    ...filler,
    chat({
      id: "deploy",
      date: "2026/03/22 (Sun) 16:40",
      turns: [
        { role: "user", content: "how do i deploy the site again" },
        { role: "assistant", content: "Run npm run deploy:legacy from the repo root." },
        { role: "user", content: "no that didnt work, says the script doesnt exist" },
        { role: "assistant", content: "It was renamed. Run npm run ship to deploy." },
      ],
    }),
  ];
  const packet = packetFor(history, "what was the command to deploy the site");
  assert.match(packet.text, /npm run ship/);
  assert.doesNotMatch(packet.text, /deploy:legacy/);
});

test("a standing rule rides along even when the message has nothing to do with it", () => {
  const history = [
    chat({
      id: "rules",
      date: "2026/02/01 (Sun) 12:00",
      turns: [
        { role: "user", content: "ugh. from now on never put semicolons in js examples, i hate them" },
        { role: "assistant", content: "Got it, no semicolons." },
      ],
    }),
    ...filler,
  ];
  const packet = packetFor(history, "how do i read a json file in node");
  assert.match(packet.text, /never put semicolons in js examples/);
});

test("'the second one' is read from the list the assistant just gave", () => {
  const history = [
    ...filler,
    chat({
      id: "names",
      turns: [
        { role: "user", content: "give me some goofy names for a chat app" },
        { role: "assistant", content: "Some ideas:\n1. Pail\n2. Beep\n3. Waffle" },
      ],
    }),
  ];
  const packet = packetFor(history, "i kinda like the second one", "names");
  assert.match(packet.text, /Beep/);
});

test("'the other one' with three options to choose from isn't guessed", () => {
  const history = [
    ...filler,
    chat({
      id: "names",
      turns: [
        { role: "user", content: "give me some goofy names for a chat app" },
        { role: "assistant", content: "Some ideas:\n1. Pail\n2. Beep\n3. Waffle" },
      ],
    }),
  ];
  const packet = packetFor(history, "nah the other one", "names");
  assert.equal(packet.resolution.status, "unsure");
});

test("a thank-you doesn't drag old history in", () => {
  const packet = packetFor(filler, "thanks!!");
  assert.doesNotMatch(packet.text, /rigatoni|flexbox|tomatoes|san diego/i);
});

test("the packet stays inside the profile's budget even when lots of history matches", () => {
  const history = Array.from({ length: 40 }, (_, i) => ({
    id: `deploy-${i}`,
    date: `2026/01/${String((i % 28) + 1).padStart(2, "0")}`,
    turns: [
      { role: "user" as const, content: `deploy notes ${i}: ${"the deploy pipeline needs the staging token and a cache bust. ".repeat(20)}` },
      { role: "assistant" as const, content: `Deploy step ${i} done. ${"Staging looks healthy after the cache bust. ".repeat(20)}` },
    ],
  }));
  const packet = buildPacket({ history, message: "what did we say about the deploy pipeline", profile: { ...profile, packetTokens: 2000 } });
  assert.ok(packet.tokens <= 2000, `packet was ${packet.tokens} tokens`);
  assert.match(packet.text, /deploy pipeline/);
  // At every ceiling, not just a round one: a packet filled to the brim still fits.
  for (let ceiling = 300; ceiling <= 3000; ceiling += 7) {
    const p = buildPacket({ history, message: "what did we say about the deploy pipeline", profile: { ...profile, packetTokens: ceiling } });
    assert.ok(p.tokens <= ceiling, `packet was ${p.tokens} tokens at a ${ceiling} ceiling`);
  }
});

test("turns already riding along raw aren't repeated in the packet", () => {
  const session = {
    id: "live",
    turns: [
      { role: "user" as const, content: "the zebra deployment keeps timing out" },
      { role: "assistant" as const, content: "Bump the zebra healthcheck timeout to 30 seconds." },
    ],
  };
  const packet = packetFor([...filler, session], "did the zebra fix work?", "live");
  assert.match(packet.recentTurns.map((t) => t.content).join(" "), /zebra healthcheck/);
  assert.doesNotMatch(packet.text, /zebra healthcheck/);
});

test("with one clear match, the packet stays far below its ceiling and still has the fact", () => {
  const history = [
    ...filler,
    chat({
      id: "plates",
      date: "2026/03/22 (Sun) 18:00",
      turns: [
        { role: "user", content: "the license plate on my new subaru is 7KXR209, can never remember it" },
        { role: "assistant", content: "Noted. You could save it in your phone's notes too." },
      ],
    }),
  ];
  const packet = packetFor(history, "whats my subaru license plate");
  assert.match(packet.text, /7KXR209/);
  assert.doesNotMatch(packet.text, /rigatoni|flexbox/, "weak matches stay out even with room to spare");
  assert.ok(packet.tokens < profile.packetTokens / 4, `a ${packet.tokens}-token packet for a one-fact question`);
});

test("a fact deep inside a very long answer still fits a small model's packet", () => {
  const essay = Array.from({ length: 60 }, (_, i) => `Paragraph ${i} about soil, compost and watering schedules for raised beds.`).join("\n\n");
  const history = [
    ...filler,
    chat({
      id: "long",
      date: "2026/03/25 (Wed) 09:00",
      turns: [
        { role: "user", content: "give me the full garden guide" },
        { role: "assistant", content: `${essay}\n\nOne last thing: your frost date in Flagstaff is May 28, so plant tomatoes after that.\n\n${essay}` },
      ],
    }),
  ];
  const packet = buildPacket({ history, message: "when is my frost date", profile: PROFILES.smallLocal });
  assert.match(packet.text, /frost date in Flagstaff is May 28/);
  assert.match(packet.text, /part of a longer turn/, "the model is told it's seeing part of a turn");
  assert.ok(packet.tokens <= PROFILES.smallLocal.packetTokens);
});

test("the packet never names chats by id, since ids can carry labels the model shouldn't see", () => {
  const history = [...filler, chat({ id: "answer_7f3e_1", date: "2026/03/26 (Thu) 10:00", turns: [{ role: "user", content: "my dentist is dr okafor on 5th street" }] })];
  const packet = packetFor(history, "who is my dentist");
  assert.match(packet.text, /dr okafor/);
  assert.doesNotMatch(packet.text, /answer_7f3e/);
});

test("the packet fits its ceiling when many short matches of mixed strength compete for the last bit of room", () => {
  const words = ["deploy", "pipeline", "staging", "token", "cache", "bust", "rollback", "canary"];
  const history = Array.from({ length: 120 }, (_, i) => ({
    id: `c${i}`,
    date: `2026/02/${String((i % 28) + 1).padStart(2, "0")}`,
    // Each chat matches a different share of the question, so confidences differ from unit to unit.
    turns: [{ role: "user" as const, content: `note ${i}: ${words.slice(0, 1 + (i % words.length)).join(" ")} ${"misc ".repeat(i % 5)}` }],
  }));
  const message = "what did we say about the deploy pipeline staging token cache bust rollback canary";
  for (let ceiling = 300; ceiling <= 1500; ceiling += 1) {
    const p = buildPacket({ history, message, profile: { ...profile, packetTokens: ceiling, minConfidence: 0 } });
    assert.ok(p.tokens <= ceiling, `packet was ${p.tokens} tokens at a ${ceiling} ceiling`);
  }
});

test("a question history never touched comes back empty even when some words match, and one it did still finds its fact", () => {
  const loose = { ...profile, minScore: 0 };
  const history = [
    ...filler,
    chat({
      id: "dog",
      date: "2026/03/12 (Thu) 09:00",
      turns: [
        { role: "user", content: "took biscuit to the vet today, she needs her rabies shot next month" },
        { role: "assistant", content: "Good call. Put the rabies booster on the calendar so it doesn't slip." },
      ],
    }),
  ];
  // Shares "flying" with the flights chat, and nothing else.
  const message = "is flying to lisbon in may worth it or is the weather bad then";
  assert.ok(buildPacket({ history, message, profile: loose }).segments.length > 0, "without the absolute bar the best weak match gets in");
  assert.equal(buildPacket({ history, message, profile }).segments.length, 0, "with it, nothing does");
  const on = buildPacket({ history, message: "when is biscuit due for the rabies shot", profile });
  assert.match(on.text, /rabies shot next month/);
});

test("a medium-confidence unit comes in as a one-line pointer whose words find it again (P15)", () => {
  const history = [
    ...filler,
    chat({
      id: "answer_9c1d_2",
      date: "2026/03/27 (Fri) 12:00",
      turns: [
        { role: "user", content: "my landlord said the lease renewal for the tempe apartment is due june 3rd, rent goes up to 1840" },
        { role: "assistant", content: "Worth asking whether they'd hold the old rate for a longer lease." },
      ],
    }),
  ];
  const message = "when is my lease renewal due";
  // Every unit the gate lets in sits under this pointerGate, so it shows as a pointer, not whole.
  const pointing = { ...profile, pointerGate: 1 };
  const packet = buildPacket({ history, message, profile: pointing });
  assert.equal(packet.segments.length, 0);
  assert.equal(packet.pointers.length, 1);
  assert.match(packet.text, /2026\/03\/27/, "the pointer has the date");
  assert.match(packet.text, /my landlord said the lease renewal/, "and the opening words");
  assert.doesNotMatch(packet.text, /1840/, "but not the whole unit");
  assert.doesNotMatch(packet.text, /answer_9c1d/, "and no chat id");
  const top = searchUnits(history, packet.pointers[0]!.query, profile.segmentTokens).hits[0]!.hit.item;
  assert.equal(top.sessionId, "answer_9c1d_2", "its quoted words bring the unit back");
  assert.ok(packet.tokens < buildPacket({ history, message, profile }).tokens);
  // With an embedder (here every cosine is 1), a close enough unit stays whole (pointerPromote), a far one drops (pointerFloor).
  const embed = () => new Float32Array([1, 0]);
  assert.match(buildPacket({ history, message, profile: { ...pointing, pointerPromote: 0.9 }, embed }).text, /1840/);
  const far = buildPacket({ history, message, profile: { ...pointing, pointerFloor: 1.1 }, embed });
  assert.equal(far.pointers.length + far.segments.length, 0);
  // Off, or with no search tool to open it, the unit comes in whole as before.
  for (const p of [profile, { ...pointing, maxToolRounds: 0 }]) {
    const whole = buildPacket({ history, message, profile: p });
    assert.equal(whole.pointers.length, 0);
    assert.match(whole.text, /1840/);
  }
});


test("today's turns older than the raw ones stay searchable, even when they share a unit with raw turns", () => {
  const turns = Array.from({ length: 10 }, (_, i) => ({ role: (i % 2 ? "assistant" : "user") as "user" | "assistant", content: i === 0 ? "my bike lock code is the year we met" : `ok ${i}` }));
  const history = [...filler, chat({ id: "today", date: "2026/03/20 (Fri)", turns })];
  const packet = packetFor(history, "what was my bike lock code again", "today");
  assert.equal(packet.recentTurns.length, profile.rawTurns);
  assert.match(packet.text, /bike lock code is the year we met/);
});

test("the pointer cap is filled by rank, gate probability, cosine or both", () => {
  const units = [
    { rank: 0, p: 0.0021, sim: 0.3 },
    { rank: 2, p: 0.0039, sim: 0.22 },
    { rank: 5, p: 0.003, sim: 0.6 },
  ];
  const kept = (pick: Parameters<typeof pickPointers>[1], cap = 1) => [...pickPointers(units, pick, cap)].sort();
  assert.deepEqual(kept("rank"), [0]);
  assert.deepEqual(kept("gate"), [2]);
  assert.deepEqual(kept("cosine"), [5]);
  // Places: gate 2,0,1 and cosine 1,2,0 for ranks 0,2,5; rank 5 sums lowest.
  assert.deepEqual(kept("mix"), [5]);
  assert.deepEqual(kept("rank", 0), []);
  assert.deepEqual(kept("rank", Infinity), [0, 2, 5]);
  // With no cosine, cosine and mix fall back to rank.
  assert.deepEqual([...pickPointers(units.map(({ rank, p }) => ({ rank, p })), "cosine", 1)], [0]);
});

test("embedding recall brings in a turn that means the same thing with none of the words", () => {
  const history = [
    ...filler,
    chat({ id: "match", date: "2026/03/01 (Sun) 18:00", turns: [{ role: "user", content: "watched Manchester United with my brother, a siblings day out" }, { role: "assistant", content: "Sounds fun!" }] }),
    chat({ id: "gift", date: "2026/03/08 (Sun) 18:00", turns: [{ role: "user", content: "I bought my sister a necklace for her birthday" }, { role: "assistant", content: "She'll love it." }] }),
  ];
  // Family words point one way, everything else the other.
  const embed = (text: string) => (/sister|brother|sibling/i.test(text) ? new Float32Array([1, 0.1]) : new Float32Array([0, 1]));
  const message = "how many siblings do I have?";
  const on = buildPacket({ history, message, profile: PROFILES.claude, embed });
  assert.match(on.text, /necklace/);
  assert.match(on.text, /matched similar meaning/);
  assert.doesNotMatch(buildPacket({ history, message, profile: { ...PROFILES.claude, embedRecall: undefined }, embed }).text, /necklace/);
  // Nothing found by words, nothing added by meaning: an off-topic message stays empty.
  assert.doesNotMatch(buildPacket({ history, message: "write me a haiku about rain", profile: PROFILES.claude, embed }).text, /necklace/);
});

test("a saved note comes in by meaning when it shares too few of the message's words", () => {
  // The draft day comes first, so it isn't among the recent turns that go word for word (their notes stay out of the packet).
  const history = [
    chat({ id: "draft", date: "2026/02/10 (Tue) 18:00", turns: [{ role: "user", content: "finished the first draft of the screenplay today" }, { role: "assistant", content: "Congrats!" }] }),
    ...filler,
  ];
  const notes = [{ topic: "first-pass edits", value: "AI-assisted tools first, manual polish last", cue: "remembered", date: "2026-02-10", from: { sessionId: "draft", turn: 0 } }];
  // Editing words point one way, everything else the other.
  const embed = (text: string) => (/edit|draft|polish|screenplay/i.test(text) ? new Float32Array([1, 0.1]) : new Float32Array([0, 1]));
  // One word shared with the note ("edit"), so only meaning brings it in.
  const message = "how should I edit the screenplay draft I finished?";
  assert.match(buildPacket({ history, message, profile, embed, notes }).text, /AI-assisted tools first/);
  assert.doesNotMatch(buildPacket({ history, message, profile: { ...profile, noteRecall: undefined }, embed, notes }).text, /AI-assisted tools first/);
  // A message that finds nothing in the history still gets a note close in meaning, and an off-topic one gets none.
  assert.match(buildPacket({ history, message: "any tips before I start editing?", profile, embed, notes }).text, /AI-assisted tools first/);
  assert.doesNotMatch(buildPacket({ history, message: "write me a haiku about rain", profile, embed, notes }).text, /AI-assisted/);
});

test("every packet line quoted from a message carries that turn's ID", async () => {
  const { aboutLine } = await import("../src/about.ts");
  const filler = Array.from({ length: 6 }, (_, i) => ({ id: `f${i}`, date: `2026/11/1${i} (Tue) 10:00`, turns: [{ role: "user" as const, content: `what glaze for batch ${i}? something blue`, id: `2026111${i}-100000000-ff0${i}` }, { role: "assistant" as const, content: `Try a cobalt wash on batch ${i}.`, id: `2026111${i}-100000000-fa0${i}` }] }));
  const history: Session[] = [
    { id: "s1", date: "2026/11/08 (Sun) 13:10", turns: [{ role: "user", content: "oh and I grabbed kilnandco.studio for the shop. From now on, always give prices in USD.", id: "20261108-131000000-ab12" }, { role: "assistant", content: "Nice domain.", id: "20261108-131000000-cd34" }] },
    ...filler,
    { id: "now", date: "2026/12/07 (Mon) 11:00", turns: [{ role: "user", content: "hey", id: "20261207-110000000-aa11" }, { role: "assistant", content: "Hi!", id: "20261207-110000000-bb22" }] },
  ];
  const p = buildPacket({ history, message: "what domain did I get for my shop again?", profile: PROFILES.claude, currentSessionId: "now" });
  assert.match(p.text, /\n- \[ab12\] "From now on, always give prices in USD\."/);
  assert.equal(aboutLine({ text: "I run a pottery shop", label: "fact" as never, p: 1, date: "2026/11/08", from: { sessionId: "s1", turn: 0 }, key: "20261108-131000000-ab12" }), "- [20261108-131000000-ab12] 2026/11/08: I run a pottery shop");
});

test("rules past their share of the packet give way to history, the oldest first, and the packet says so", () => {
  const rule = (i: number) => `Always follow house rule number ${i} about ${"the very particular way things are done here ".repeat(2)}ok.`;
  const rules: Session = { id: "rules", date: "2026/01/01 (Thu) 10:00", turns: Array.from({ length: 300 }, (_, i) => [{ role: "user" as const, content: rule(i) }, { role: "assistant" as const, content: "Got it." }]).flat() };
  const priya: Session = { id: "family", date: "2026/03/06 (Fri) 21:15", turns: [{ role: "user", content: "my sister priya just told me shes moving to denver in april" }, { role: "assistant", content: "That's a big change." }] };
  for (const p of [PROFILES.claude, PROFILES.smallLocal]) {
    const packet = buildPacket({ history: [rules, ...filler, priya], message: "when is my sister priya moving to denver", profile: p });
    assert.ok(packet.tokens <= p.packetTokens, `${p.name}: ${packet.tokens}`);
    assert.match(packet.text, /moving to denver in april/, p.name);
    assert.match(packet.text, /house rule number 299 /);
    assert.doesNotMatch(packet.text, /house rule number 0 /);
    assert.match(packet.text, new RegExp(`\\(${300 - packet.rules.length} more rules left out to fit, the oldest or longest; read_registers lists them\\.\\)`));
  }
  const few = buildPacket({ history: [{ ...rules, turns: rules.turns.slice(0, 6) }], message: "hello there friend", profile });
  assert.equal(few.rules.length, 3);
  assert.doesNotMatch(few.text, /rules? left out/);
});

test("one huge unspaced message can't fill the packet after it", () => {
  for (const text of ["x9".repeat(30_000), "猫".repeat(60_000)]) {
    const history: Session[] = [{ id: "now", date: "2026/04/02 (Thu) 09:00", turns: [{ role: "user", content: text }, { role: "assistant", content: "That's a lot of data." }] }];
    const packet = buildPacket({ history, message: "what was that data I sent you", profile: PROFILES.smallLocal, currentSessionId: "now" });
    assert.ok(packet.tokens <= PROFILES.smallLocal.packetTokens, `${packet.tokens}`);
  }
});

test("history in other languages is searched", () => {
  for (const [said, asked, found] of [
    ["私の猫の名前はミケです", "私の猫の名前は何ですか", /ミケ/],
    ["Мою кошку зовут Мурка", "Как зовут мою кошку?", /Мурка/],
    ["我的猫的名字是咪咪", "我的猫的名字是什么", /咪咪/],
    ["แมวของฉันชื่อมะลิ", "แมวของฉันชื่ออะไร", /มะลิ/],
    ["Wir ziehen im März nach München um", "wann ziehen wir nach munchen", /März/],
  ] as const) {
    const packet = packetFor([{ id: "x", date: "2026/03/01", turns: [{ role: "user", content: said }, { role: "assistant", content: "OK" }] }, ...filler], asked);
    assert.equal(packet.retrieved, true, asked);
    assert.match(packet.text, found, asked);
  }
});

test("a line cut inside an emoji leaves no half of it in the packet", () => {
  const reply = `${"a".repeat(236)}😀 and the rest of a long first line that goes on for a while`;
  const turns = [["one", reply], ["two", "Fine."], ["three", "Fine too."]].flatMap(([q, r]) => [{ role: "user" as const, content: q! }, { role: "assistant" as const, content: r! }]);
  const packet = buildPacket({ history: [{ id: "now", turns }], message: "and four", profile: { ...profile, recentAnswers: 3 }, currentSessionId: "now" });
  assert.match(packet.text, /a{236}/);
  assert.doesNotMatch(packet.text, /\p{Surrogate}/u);
});
