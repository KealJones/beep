// Follow-ups that lean on what was just said: "go", "do all that", "multiply it by 32", "the second one", "thanks!!",
// "you forgot", "it's actually the 24th". Most of these need no search, only the write-time registers.
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildPacket, passageKey, PROFILES, rebuildLedger, TAKING_UP, type Session, type Turn } from "../src/index.ts";
import { extractNotes } from "../src/notes.ts";
import { buildRegisters, declines, extractRules } from "../src/registers.ts";
import { filler } from "./fixtures.ts";

const profile = PROFILES.claude;
const today = (turns: Turn[]): Session => ({ id: "today", date: "2026/04/02 (Thu) 09:00", turns });
const ask = (turns: Turn[], message: string, extra: Partial<Parameters<typeof buildPacket>[0]> = {}) =>
  buildPacket({ history: [...filler, today(turns)], message, profile, currentSessionId: "today", ...extra });
const u = (content: string): Turn => ({ role: "user", content });
const a = (content: string): Turn => ({ role: "assistant", content });

test("'go' takes up the offer the last reply made", () => {
  const p = ask([u("my landlord still hasn't fixed the heater"), a("That's past the 7 days your lease allows. Want me to draft a short email to your landlord citing that clause?")], "go");
  assert.equal(p.resolution.status, "resolved");
  assert.match(p.text, /takes up your offer: "[^"]*draft a short email/);
});

test("'yes' after a reply with two offers asks which instead of guessing", () => {
  const p = ask([u("plan my saturday"), a("Want me to book the 10am climbing slot? I can also find a lunch spot near the gym.")], "yes");
  assert.equal(p.resolution.status, "unsure");
  assert.match(p.text, /climbing/);
  assert.match(p.text, /lunch spot/);
});

test("'now do all that' takes up the latest reply's offers, not every offer still open", () => {
  const p = ask(
    [
      u("the shard upload keeps failing"),
      a("It's the 64 MB limit. Should I write a script that splits the files?"),
      u("hm ok"),
      a("Also, want me to add a retry with backoff to the uploader?"),
      u("wait what about the logs"),
      a("The logs rotate daily. Shall I add a size cap to them too?"),
    ],
    "now do all that",
  );
  assert.equal(p.resolution.status, "resolved");
  assert.match(p.text, /covers every open offer of your latest reply[^\n]*size cap/);
  assert.doesNotMatch(p.text, /Reference resolved[^\n]*(?:splits the files|retry with backoff)/);
});

test("a reply with no offers in between doesn't hide the offer before it, from any day, and nothing older comes with it", () => {
  const yesterday: Session = { id: "yesterday", date: "2026/04/01 (Wed) 20:00", turns: [u("my plants keep dying"), a("Overwatering, most likely. Want me to make a watering schedule?")] };
  const turns = [u("the shard upload keeps failing"), a("It's the 64 MB limit. Should I write a script that splits the files?"), u("what's the limit on the paid plan?"), a("5 GB per file.")];
  for (const message of ["do all that", "go"]) {
    const p = buildPacket({ history: [...filler, yesterday, today(turns)], message, profile, currentSessionId: "today" });
    assert.equal(p.resolution.status, "resolved", message);
    assert.match(p.text, /Reference resolved[^\n]*splits the files/, message);
    assert.doesNotMatch(p.text, /Reference resolved[^\n]*watering/, message);
  }
  // With nothing on the table today, the latest reply with offers still open is yesterday's.
  const next = buildPacket({ history: [...filler, yesterday, today([u("what's 6 times 7?"), a("42.")])], message: "go", profile, currentSessionId: "today" });
  assert.match(next.text, /takes up your offer: "Want me to make a watering schedule\?"/);
});

test("a reply with several offers: 'do all that' takes all of them, 'go' asks which", () => {
  const turns = [u("plan my saturday"), a("Want me to book the 10am climbing slot? I can also find a lunch spot near the gym. Should I add both to your calendar?")];
  const all = ask(turns, "do all that");
  assert.equal(all.resolution.status, "resolved");
  for (const offer of [/climbing slot/, /lunch spot/, /calendar/]) assert.match(all.text, offer);
  const go = ask(turns, "go");
  assert.equal(go.resolution.status, "unsure");
  assert.match(go.text, /could take up 1\) "[^"]*climbing[^"]*" or 2\) "[^"]*lunch spot[^"]*" or 3\) "[^"]*calendar/);
});

test("an offer talked over in voice is taken up, and labeled as never heard", () => {
  const p = ask(
    [u("the shard upload keeps failing"), a("It's the 64 MB limit. Also, want me to add a retry with backoff to the uploader?"), u("[The user interrupted you; they heard up to \"It's the 64 MB limit.\"]\n\nwait what about the logs"), a("The logs rotate daily.")],
    "now do all that",
  );
  assert.equal(p.resolution.status, "resolved");
  assert.match(p.text, /retry with backoff[^)]*\(talked over, never heard\)/);
});

test("'go' takes up the offer with what was asked since: the packet carries the offer's reply and everything after it", () => {
  const turns = [
    u("the shard upload keeps failing"),
    a("It's the 64 MB limit. Should I write a script that splits the files?"),
    u("also make it gzip each piece"),
    a("Sure, splitting and gzipping each piece works."),
  ];
  const p = ask(turns, "go");
  assert.equal(p.resolution.status, "resolved");
  assert.match(p.text, /takes up your offer: "Should I write a script that splits the files\?"/);
  // The offer's reply and the change asked for since come word for word; the last reply rides along raw already.
  const at = p.text.indexOf(TAKING_UP);
  assert.ok(at >= 0);
  assert.equal(
    p.text.slice(at).split("\n").slice(1, 3).join("\n"),
    `assistant [${passageKey("today", 1)}]: It's the 64 MB limit. Should I write a script that splits the files?\nuser [${passageKey("today", 2)}]: also make it gzip each piece`,
  );
  assert.deepEqual(p.recentTurns.map((t) => t.content), ["Sure, splitting and gzipping each piece works."]);
  // Once "go" is in the log, its "taken" event names those turns.
  const taken = rebuildLedger([...filler, today([...turns, u("go")])]).offers.at(-1)!.events.find((e) => e.status === "taken")!;
  assert.deepEqual(taken.span, ["today#1", "today#2", "today#3"]);
  assert.equal(taken.turn, "today#4");
});

test("a long stretch since the offer keeps the offer's reply and drops the oldest turns after it first", () => {
  const between = Array.from({ length: 30 }, (_, i) => [u(`side question ${i} ${"about this and that ".repeat(20)}`), a(`answer ${i} ${"with some detail ".repeat(20)}`)]).flat();
  const turns = [u("the shard upload keeps failing"), a("It's the 64 MB limit. Should I write a script that splits the files?"), ...between, u("also make it gzip each piece"), a("Sure, gzip too.")];
  const p = ask(turns, "go", { profile: { ...profile, packetTokens: 1200 } });
  assert.ok(p.tokens <= 1200, `${p.tokens} tokens`);
  const section = p.text.slice(p.text.indexOf(TAKING_UP));
  assert.match(section, /^[^\n]+\nassistant \[[^\]]+\]: It's the 64 MB limit\. Should I write/);
  assert.match(section, /user \[[^\]]+\]: also make it gzip each piece/);
  assert.doesNotMatch(section, /side question 0 /);
});

test("'multiply it by 2' uses the headline of the last answer, not its last number", () => {
  const p = ask([u("how much is in my hysa now"), a("About $5,500: $5,400 in deposits plus roughly $100 in interest.")], "multiply it by 2");
  assert.equal(p.resolution.status, "resolved");
  assert.match(p.text, /'it' read as \$5,500/);
  const rent = ask([u("what's 60% of my rent"), a("60% of $2,900 is $1,740 a month.")], "and double that");
  assert.match(rent.text, /'it' read as \$1,740/);
});

test("numbers in a list aren't a result", () => {
  const p = ask([u("what plans are there"), a("Two options:\n1. Basic, $20 a month\n2. Pro, $35 a month")], "double it");
  assert.equal(p.resolution.status, "unsure");
  assert.match(p.text, /no earlier number/);
});

test("'the second one' finds a list that scrolled out of the raw window", () => {
  const chatter = Array.from({ length: 4 }, (_, i) => [u(`side question ${i} about knots`), a(`Answer ${i} about knots.`)]).flat();
  const p = ask([u("give me hike ideas"), a("1. Mount Si\n2. Rattlesnake Ledge\n3. Poo Poo Point"), ...chatter], "tell me more about the second one");
  assert.equal(p.resolution.status, "resolved");
  assert.match(p.text, /Rattlesnake Ledge/);
});

test("a rule said mid-sentence is kept whole with its scope; pasted advice isn't a rule", () => {
  assert.deepEqual(extractRules("ok so for the tilde repo from now on always write typescript, never suggest python for it."), [
    "ok so for the tilde repo from now on always write typescript, never suggest python for it.",
  ]);
  assert.deepEqual(extractRules("Remember to be patient with yourself. Remember to drink water."), []);
  assert.deepEqual(extractRules("never mind, that's fine"), []);
});

test("a muted rule leaves the packet", () => {
  const rule = "Always answer in metric.";
  const turns = [u(rule), a("Will do."), u("how tall is denali")];
  assert.match(ask(turns, "and k2?").text, /Always answer in metric/);
  assert.doesNotMatch(ask(turns, "and k2?", { mutedRules: [rule] }).text, /Always answer in metric/);
});

test("'thanks!!' builds no packet and claims no unclear reference", () => {
  const p = ask([u("fix my regex"), a("Use ^\\d{3}-\\d{4}$.")], "thanks!!");
  assert.equal(p.retrieved, false);
  assert.doesNotMatch(p.text, /Reference unclear/);
  assert.equal(p.segments.length, 0);
});

test("'you forgot the tax' marks the answer before it as rejected", () => {
  const history: Session[] = [today([u("total for 3 shirts at $20"), a("That's $60."), u("you forgot the tax")])];
  const regs = buildRegisters(history, 2);
  assert.ok(regs.rejected.has("today#1"), [...regs.rejected].join(","));
});

test("'it's actually the 24th' is linked to the date it replaces, so the old one reads as changed", () => {
  const history: Session[] = [
    ...filler,
    { id: "march", date: "2026/03/01 (Sun) 10:00", turns: [u("my dentist appointment is on the 22nd"), a("Noted, the 22nd.")] },
    { id: "later", date: "2026/03/10 (Tue) 10:00", turns: [u("the dentist moved it, it's actually the 24th now"), a("Got it, the 24th.")] },
  ];
  const p = buildPacket({ history, message: "when is my dentist appointment", profile });
  assert.match(p.text, /on the 22nd \[changed later \(said 2026\/03\/10[^\]]*24th/);
});

test("an old answer about prices carries a check-before-repeating note", () => {
  const history: Session[] = [
    ...filler,
    { id: "models", date: "2025/12/01 (Mon) 10:00", turns: [u("which hosted models have a free tier for my side project"), a("GitHub Models has a free tier with rate limits per day.")] },
  ];
  const p = buildPacket({ history, message: "which hosted models had a free tier for my side project", profile });
  assert.match(p.text, /may have changed: check before repeating/);
});

test("a search that finds nothing says so, when the profile asks for it", () => {
  const off = ask([], "what did I name my sourdough starter");
  assert.doesNotMatch(off.text, /nothing relevant found/);
  const on = buildPacket({ history: [...filler, today([])], message: "what did I name my sourdough starter", profile: { ...profile, notFound: true }, currentSessionId: "today" });
  assert.equal(on.segments.length, 0);
  assert.match(on.text, /Searched past chats for "[^"]*sourdough[^"]*": nothing relevant found\./);
  const general = buildPacket({ history: [...filler, today([])], message: "write me a sourdough schedule", profile: { ...profile, notFound: true }, currentSessionId: "today" });
  assert.doesNotMatch(general.text, /nothing relevant found/, "a request that isn't about the past gets no line");
});

test("a hit on a question brings the answer that sits in the next unit", () => {
  const question = `whats the cheapest way to get from boston to lisbon in may? ${"I can fly any weekday and carry on only, and I don't mind one stop if it saves real money. ".repeat(5)}`;
  const answer = `${"Fares move a lot week to week, so treat this as a snapshot of what the search showed. ".repeat(14)}Best I see: TAP nonstop at $412 round trip.`;
  const history: Session[] = [...filler, { id: "trip", date: "2026/02/01 (Sun) 10:00", turns: [u(question), a(answer)] }];
  const p = buildPacket({ history, message: "what was the cheapest way from boston to lisbon you found", profile: { ...profile, answerFollows: true } });
  assert.match(p.text, /\$412/);
});

test("the topic window carries earlier same-topic turns raw, and stops where the topic changed", () => {
  const turns = [
    u("what should I name my new kitten"),
    a("Miso, Biscuit or Pepper are popular kitten names."),
    ...Array.from({ length: 4 }, (_, i) => [u(`my sourdough starter smells sour, day ${i}`), a(`A sour sourdough starter on day ${i} is normal; feed it.`)]).flat(),
  ];
  const wide = ask(turns, "should I feed the sourdough starter again", { profile: { ...profile, topicTokens: 2000 } });
  assert.equal(wide.recentTurns.length, 8, "all four sourdough exchanges ride along");
  assert.equal(ask(turns, "should I feed the sourdough starter again").recentTurns.length, profile.rawTurns);
});

test("a rule in a quoted passage isn't the user's; one in their own words beside it is", () => {
  const rules = (text: string) => buildRegisters([today([u("hi"), a("Always use tabs."), u(text)])], 2).rules.map((r) => r.text);
  assert.deepEqual(rules("> Always use tabs.\n\nnot sure about that"), []);
  assert.deepEqual(rules("> Always use tabs.\n\nNever use tabs."), ["Never use tabs."]);
  // The same for taking up an offer, turning down an answer, changing a fact and saying what you like.
  const offered = [u("my landlord still hasn't fixed the heater"), a("Your rent is $1,740 a month. Want me to draft a letter to your landlord?")];
  const reads = (said: string) => ask(offered, said).text.match(/Reference resolved[^\n]*/)?.[0];
  assert.equal(reads("> I could also do both and handle everything in one go.\n\nhmm not yet, what would that touch?"), undefined);
  assert.equal(reads("> Want me to draft a letter to your landlord?\n\nyes"), reads("yes"));
  assert.ok(reads("yes"));
  assert.equal(reads("> Your rent is $1,740 a month.\n\nyes"), undefined, "a yes to another part");
  assert.equal(reads("> Your rent is $1,740 a month.\n\nadd that to my list, and 5 more"), undefined);
  const two = [u("my landlord still hasn't fixed the heater"), a("Want me to draft a letter to your landlord? Or I can find a repair shop nearby.")];
  assert.match(ask(two, "> draft a letter to your landlord\n\nyes").text, /takes up your offer: "[^"]*letter/);
  const regs = (...turns: Session["turns"]) => buildRegisters([today(turns)], 2);
  assert.equal(regs(u("2+2?"), a("It is 5."), u("> It is 5.\n\nno, that's wrong")).rejected.size, 1);
  assert.equal(regs(u("a plan?"), a("Do A. Then do B."), u("> Do A.\n\nno, skip it\n\n> Then do B.\n\nyes")).rejected.size, 0, "a no to one part isn't one to all of it");
  assert.equal(declines("> It has 7 days.\n\nno, it's 14\n\n> Want me to draft an email?\n\nyes", "draft an email"), false);
  assert.equal(declines("> Want me to draft an email?\n\nno", "draft an email"), true);
  assert.equal(regs(u("the meeting is on March 3"), a("Actually it could move to March 9 if they ask."), u("> Actually it could move to March 9 if they ask.\n\nwhy would it move?")).updates.size, 0);
  assert.deepEqual(extractNotes([today([u("hi"), a("I prefer tabs for this repo."), u("> I prefer tabs for this repo.\n\nwhy?")])]), []);
});

test("a polite 'no' doesn't reject the answer before it; a real one does", () => {
  const answer = "Hold the reset button for 12 seconds.";
  const rejected = (said: string, reply = answer) => buildRegisters([today([u("how do I reset the router"), a(reply), u(said)])], 2).rejected.size > 0;
  for (const said of ["No problem, thanks!", "No worries, that worked", "no worries", "no more questions, great answer", "No, go ahead", "Nah I'm good, thank you so much", "nah i’m good", "no thanks", "No need, got it", "no, that's all", "no cream?", "no idea, let me check", "no hay problema", "no thanks, not right now", "no thanks, I'm still not sure", "no thanks, nothing wrong with it", "No thanks, I can't do dairy", "no thanks, I'm broke", "No worries, my laptop crashed earlier so I'm behind", "No matter, thanks anyway", "No one else, thanks", "No thanks, that fixed it, the tests don't fail anymore", "no that's great, nothing broke", "no thanks, it was broken before but your fix worked", "No problem, you missed nothing"])
    assert.equal(rejected(said), false, said);
  for (const said of ["no", "Nope.", "no, that's wrong", "no it's 30 seconds", "No that didn't work", "nah the other one", "no, not that one", "not quite", "wrong", "you forgot the power light", "No that's all wrong", "no thanks, that's wrong", "No doubt that's wrong", "No that's all broken", "no that's it, it's broken now", "no thanks that broke it", "No, that's okay but it doesn't compile", "No, that's fine but you missed the second one", "no that worked before, now it fails", "no one asked for that", "no thanks, that's garbage", "no thanks, that was wrong", "no thanks, the answer is wrong", "No thanks, it's not working", "no I'm good, but you deleted my file", "No that's okay but it's the wrong file", "no matter what I try it crashes", "no problem is that it still crashes", "no, more like 30", "eso no"])
    assert.equal(rejected(said), true, said);
  // A bare "no" answers the question a reply ends in; anything more is still about the answer.
  assert.equal(rejected("no", `${answer} Want me to write that down?`), false);
  assert.equal(rejected("no, that's wrong", `${answer} Want me to write that down?`), true);
  const packet = buildPacket({ history: [...filler, { id: "router", date: "2026/03/20 (Fri) 10:00", turns: [u("how do I reset the router"), a(answer), u("No problem, thanks!")] }], message: "how do I reset the router", profile });
  assert.match(packet.text, /12 seconds/);
});

test("ordinary requests aren't read as follow-ups, and follow-ups still are", () => {
  const offered = [u("my landlord still hasn't fixed the heater"), a("Your rent is $1,740 a month. Want me to draft a letter to your landlord?")];
  const reads = (said: string) => ask(offered, said).text.match(/Reference (?:resolved|unclear)[^\n]*/)?.[0];
  for (const said of ["Run the tests and make sure everything passes", "make a packing list for both kids", "send the report to both managers", "add that to my grocery list", "how many times did that happen?", "add tests for it", "double check that", "add tax to this invoice template", "add ten to this list of names", "are there multiple versions of it?"])
    assert.equal(reads(said), undefined, said);
  for (const said of ["now do all that", "go do all that", "ok do both", "yes, do everything you suggested", "sounds good, do all of that please", "do both, and keep it short", "haz todo eso"]) assert.match(reads(said) ?? "", /covers every open offer/, said);
  for (const said of ["multiply it by 32", "divide that by two", "and double that", "add 8% tax to it", "add that to 500", "what's 20% of that", "what's 12 times that", "that plus $50", "subtract 40 from it", "what is that squared", "divide that in half", "add 5 more to that", "times that by 3", "add ten to it", "add tax to that and round up", "add tax to that"])
    assert.match(reads(said) ?? "", /'it' read as \$1,740/, said);
  // A short question that opens like small talk is looked up.
  for (const said of ["word count?", "nice places?", "perfect gift?"]) assert.equal(ask(offered, said).retrieved, true, said);
  for (const said of ["thanks so much!", "nice one", "word", "great thanks"]) assert.equal(ask(offered, said).retrieved, false, said);
});

test("a 'yes' to a reply that asked something of its own doesn't take up an older offer; 'go' still does", () => {
  const turns = [u("my landlord still hasn't fixed the heater"), a("Want me to draft a letter to your landlord?"), u("what food should I get my dog"), a("Depends on size. Is your dog a large breed?")];
  assert.doesNotMatch(ask(turns, "yes").text, /takes up your offer/);
  assert.match(ask(turns, "go").text, /takes up your offer/);
  assert.ok(!rebuildLedger([today([...turns, u("yes")])]).offers[0]!.events.some((e) => e.status === "taken"));
});

test("only a correction changes an earlier fact it shares no word with", () => {
  const dentist = "My dentist appointment with Dr Voss is on March 3rd at 2pm";
  const changed = (said: string) => buildRegisters([today([u(dentist), a("Noted."), u(said)])], 2).updates.size > 0;
  for (const said of ["Can you update my standup reminder to 9am?", "actually, what time is it in Tokyo when it's 9am here?", "I'd rather have dinner at 7pm instead", "can you update my dentist reminder to 9am"]) assert.equal(changed(said), false, said);
  for (const said of ["actually it's the 24th", "oh wait, it's actually at 4pm", "correction: 4pm", "update: 4pm", "actually 4pm", "They moved it to 4pm", "FYI they moved it to 10am", "Heads up, they moved it to 10am", "They just moved it to 10am", "My boss moved it to 10am", "it's been moved to 10am", "moved it to 10am", "the meeting's moved to 10am", "They moved it to 10am, can you fix the calendar?", "it's at 4pm instead", "Actually let's do 4pm instead", "Turns out it's actually at 4pm", "the dentist moved it to the 24th"]) assert.equal(changed(said), true, said);
});

test("a pasted line of numbers doesn't slow every message after it", () => {
  const start = performance.now();
  buildRegisters([today([u("1234567,".repeat(15_000)), a("ok")])], 2);
  assert.ok(performance.now() - start < 500, `${Math.round(performance.now() - start)} ms`);
});
