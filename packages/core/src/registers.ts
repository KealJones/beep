// Registers: what the packet carries without searching, tagged when a turn is written. Standing rules, the numbers
// the assistant gave (with the sentence that says what each is), later updates to earlier facts, and which answers
// were shot down. Open offers live in the offers ledger (loops.ts).

import type { Session, TurnRef } from "./chat.ts";
import { contentWords } from "./text.ts";

/** A number the assistant gave, with the sentence it sits in, so the model sees what it is. */
export interface Num {
  value: string;
  sentence: string;
}

/** One assistant turn's numbers. `headline` is the answer itself when the turn makes it clear; else it's left out. */
export interface Result {
  headline?: Num;
  numbers: Num[];
  from: TurnRef;
}

/** A user turn that changed an earlier fact ("update: it's actually the 24th"), linked when it was said. */
export interface Update {
  text: string;
  from: TurnRef;
  /** The earlier turn it replaces. */
  replaces: TurnRef;
}

export interface Registers {
  rules: { text: string; from: TurnRef }[];
  /** Assistant turns with numbers, newest last. "Multiply it by 32" reads the last one's headline. */
  results: Result[];
  /** The assistant's latest answers, newest last. */
  recentAnswers: { text: string; from: TurnRef }[];
  /** Assistant turns the user rejected or corrected ("no", "that didn't work", "you forgot…"). */
  rejected: Set<string>;
  /** Earlier user turns a later one changed, keyed by refKey of the old turn. */
  updates: Map<string, Update>;
}

export const refKey = (r: TurnRef) => `${r.sessionId}#${r.turn}`;
export const parseRef = (key: string): TurnRef => ({ sessionId: key.slice(0, key.lastIndexOf("#")), turn: Number(key.slice(key.lastIndexOf("#") + 1)) });

// ---- Cues, English and Spanish. Whole-message cues are anchored so a long message that merely starts with "ok" isn't one.

/** A short message that takes up an offer: "go", "yes", "do it", "dale". */
const ACK = /^\s*(?:(?:ok(?:ay)?|alright|all right|yeah|yes|yep|yup|sure|sí|si|dale|claro|va|órale|orale)[\s,!.]*)*(?:go(?: ahead| for it)?|yes|yeah|yep|yup|sure|do it|do that|please do|sounds good|let'?s do it|let'?s go|ok(?:ay)?|dale|sí|si|hazlo|claro|va|órale|orale|adelante)[\s!.]*$/i;
/**
 * "go do all that", "do both", "haz todo eso": every open offer, not just the last. It has to be the message, after a few
 * words of lead-in at most ("sounds good, "): "run the tests and make sure everything passes" and "send it to both managers" aren't.
 */
const BUNDLE =
  /^\s*(?:[^.!?\n]{0,30}?[,.!?]\s+)?(?:(?:ok|okay|yes|yeah|yep|sure|now|then|please|and|so|just|go|ahead|can you|could you|you can|let'?s|sí|si|dale|ahora)[\s,]+)*(?:do|run|handle|make|send|haz|hazlo|hagan)(?: me| us)? (?:all (?:of )?(?:that|those|them|it|this|these)|everything|both(?: of (?:them|those|these))?|todo(?: eso)?)(?: (?:(?:that |which )?you(?:'ve| just)? (?:said|suggested|mentioned|listed|offered|proposed)|now|please|for me|too|por favor))*\s*(?:$|[.,;!?\n]|(?:and|but|y|pero)\b)/i;
const BUNDLE_CHARS = 400;
/** Thanks and small talk: nothing to look up and nothing accepted. "word count" and "perfect gift?" are neither. */
const SMALL_TALK = /^\s*(?:(?:word|bet)|(?:thanks?|thank you|thx|ty|lol|lmao|haha+|nice|perfect|awesome|cool|great|gracias|got it|makes sense|love it|amazing)\b[\s\w]{0,12}?)[\s!.]*$/i;
const NEGATIVE =
  /^\s*(?:no\b|nope\b|nah\b|wrong\b|not that\b|not quite\b|that'?s (?:wrong|not (?:it|right|what))|that (?:didn'?t|did not|doesn'?t|does not) work|that'?s not|you forgot\b|you missed\b|not what i asked|eso no\b|está mal|esta mal|te olvidaste)/i;
/** Opens with "no" and says no such thing: "no problem, thanks!", "no worries", "no idea", "no cream?". */
const NOT_A_NO =
  /^\s*(?:no (?:problem|worries|worry|prob|biggie|sweat|stress|rush|hurry|pressure|doubt|idea|clue|matter|one|(?:more |other |further )?questions?|hay problema|te preocupes|pasa nada|importa|sé)(?![a-z])|(?:no|nope|nah)[\s,.!-]+(?:go ahead|carry on|keep going|continue)\b|no \w+\?\s*$)/i;
/** Turns down what was offered or asked, and finds nothing wrong with the answer: "no thanks", "nah I'm good", "no, that's all". */
const NO_THANKS =
  /^\s*(?:no|nope|nah)[\s,.!-]+(?:thanks?|thank you|thx|ty|need|(?:i['’]?m|we['’]?re) (?:good|fine|ok|okay|all set)|that['’]?s (?:all|it|fine|ok|okay|good|great|perfect|everything)|that worked|gracias|hace falta|es necesario)(?![a-z])/i;
/**
 * Says the answer is wrong, however politely it opened: "no thanks, that's wrong", "no matter what I try it crashes".
 * The fault has to be the answer's: "no thanks, I'm broke" and "no worries, my laptop crashed" find nothing wrong with it.
 */
const FAULT = new RegExp(
  [
    /\b(?:it|that|this)(?:['’]s| is)(?: (?:just|still|also|all|now))* (?:wrong|the wrong|incorrect|broken|outdated|useless|bad|garbage|nonsense|made up|messed up|not (?:right(?! now)|true|helpful|what i (?:asked|meant|wanted)))\b/,
    /\b(?:it|that|this|you)(?: (?:just|still|also))* (?:broke|break|breaks|crash(?:es|ed)?|fail(?:s|ed)|errors|missed|forgot|skipped|ignored|deleted|hallucinated)\b(?! nothing)/,
    /\b(?:it|that|this)(?: (?:just|still|also))* (?:does|did|is|wo|ca)(?:n['’]?t| not) (?:work|run|load|open|help|compile|build|fix|match|answer)\b(?! before)/,
    /\b(?:it|that|this|the answer)(?: was|['’]s all| is all| is) (?:wrong|incorrect)\b|\bthey['’]?re (?:all )?wrong\b|\bwrong answer\b|\bit['’]?s not working\b/,
    /^\s*no one asked\b/,
  ]
    .map((r) => r.source)
    .join("|"),
  "i",
);
/** A sentence that sets a standing rule. "From now on" counts anywhere in it; the rest must open it. */
const RULE_ANYWHERE = /\b(?:from now on|going forward|from here on(?: out)?|de ahora en adelante|a partir de ahora)\b/i;
const RULE_START = /^(?:(?:ok|okay|so|and|also|please|pls|oh)[,\s]+)*(?:always|never(?! ?mind)|don'?t ever|do not ever|siempre|nunca|no vuelvas a)\b/i;
/** A user turn that changes an earlier fact. "Update" asking for something ("update my reminder to 9am") isn't one. */
const UPDATE = /\b(?:actually|update(?! (?:my|the|your|our|his|her|their|this|that|it|its|me|a|an|all)\b)|correction|scratch that|changed (?:it )?to|moved (?:it )?to|now it'?s|instead|en realidad|cambió a|cambio a|ahora es)\b/i;
/** A message that is only a correction, so it changes the last thing said even when it shares no word with it: "actually it's the 24th". */
const BARE_UPDATE = /^\W*(?:(?:oh|ok|okay|so|wait|sorry|no|hmm|ugh|hey|fyi|heads up|and|but|actually)[\s,.:!]+)*(?:actually,?\s+(?:(?:it['’]?s|it is|that['’]?s|make (?:it|that)|i meant|the|on|at)\b|[$€£]?\d|\w+\W*$)|it['’]?s actually\b|update:|turns out\b|(?:they|we|he|she|it)(?:['’](?:ve|s)| have| has| was| got)?(?: been)?(?: just)? (?:moved|changed)(?: it)? to\b|(?:(?:my|the) \w+(?:['’]s| has| was)?(?: been)?(?: just)? )?(?:moved|changed) (?:it to\b|to (?=[$€£]?\d|noon\b|\w+day\b))|(?:it['’]?s|let['’]?s (?:do|make it))(?: at| on)? [^\s,]+(?: [^\s,]+)? instead\b|(?:correction|scratch that|now it['’]?s|en realidad|ahora es)\b)(?:[^?]{0,60}|[^?,.]{0,30}[,.] [^?]{0,60}\?)$/i;
const MONTH = "jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?";
const SLOTS: Record<string, RegExp> = {
  date: new RegExp(`\\b(?:(?:${MONTH})\\.? \\d{1,2}(?:st|nd|rd|th)?|\\d{1,2}(?:st|nd|rd|th)(?: of (?:${MONTH}))?|\\d{1,2}/\\d{1,2}(?:/\\d{2,4})?|(?:mon|tues|wednes|thurs|fri|satur|sun)day)\\b`, "i"),
  time: /\b\d{1,2}(?::\d{2})?\s?(?:am|pm)\b|\b\d{1,2}:\d{2}\b/i,
  money: /[$€£]\s?\d[\d,]*(?:\.\d+)?|\b\d[\d,]{0,15}(?:\.\d+)?\s?(?:dollars|bucks|pesos)\b/i,
};
const NUMBER =
  /[$€£]?\d[\d,]*(?:\.\d+)?(?:\s?(?:%|percent\b|[kKMB]\b|GB\b|MB\b|KB\b|TB\b|mph\b|mpg\b|miles?\b|mi\b|km\b|hours?\b|hrs?\b|minutes?\b|mins?\b|days?\b|weeks?\b|months?\b|years?\b|lbs?\b|kg\b|tokens?\b))?/g;
/** The number right after these is the answer: "= 512", "is $1,740", "comes to about 3 hours". */
const ANSWER_LEAD = /(?:=|\bis|\bare|\bcomes? to|\bequals|\btotals?|\bworks out to|\bcomes out to)\s*(?:about|around|roughly|approximately|~)?\s*$/i;
const APPROX_START = /^(?:about|around|roughly|approximately|~|it'?s|that'?s|that is|it is)\b/i;
const LIST_LINE = /^\s*(?:\d+[.)]|[-*•])\s/;
// The web app's note on the message after a talked-over reply (apps/web/src/voice.ts interruptNote).
const INTERRUPTED = /\[The user interrupted/;
const INTERRUPTED_NOTE = /\[The user interrupted[^\]]*\]/g;

/** The message without the passages it quotes (> lines): those are someone else's words, usually Beep's. */
export const ownWords = (text: string) => text.replace(/^ {0,3}>.*$/gm, "");
export const isAck = (message: string) => ACK.test(ownWords(message));
export const isBundle = (message: string) => ownWords(message).length <= BUNDLE_CHARS && BUNDLE.test(spoken(ownWords(message)));
export const isSmallTalk = (message: string) => SMALL_TALK.test(ownWords(message)) && !isBundle(message);
const isNo = (message: string) => NEGATIVE.test(message) && (!NOT_A_NO.test(message) || FAULT.test(message));
const isRejection = (message: string) => isNo(message) && (!NO_THANKS.test(message) || FAULT.test(message));
/** Several quoted parts are answered one by one, so a "no" to the first isn't about the whole reply, or an offer further down. */
const inParts = (message: string) => (message.match(/(?:^ {0,3}>.*\n?)+/gm)?.length ?? 0) > 1;
export const isNegative = (message: string) => isRejection(ownWords(message)) && !inParts(message);
/** Whether a reply's last sentence is a question. */
export const endsAsking = (reply: string) => /[?？][^\p{L}\p{N}?？]*$/u.test(reply);
/** Whether a message shoots down the reply before it. A bare "no" to a reply that ends in a question answers the question. */
const rejects = (message: string, reply: string) => isNegative(message) && !(/^\s*(?:no|nope|nah)[\s,.!]*$/i.test(ownWords(message)) && endsAsking(reply));
export const isInterrupted = (message: string) => INTERRUPTED.test(message);
/** The message without the web app's interruption note: only the words the user said. */
export const spoken = (message: string) => message.replace(INTERRUPTED_NOTE, "").trim();

// Words that make a sentence an offer, or Spanish function words the English stopword list misses; not what it's about.
const OFFER_FILLER = new Set(["want", "wanna", "quiere", "quier", "say", "go", "word", "que", "el", "la", "los", "las", "de", "del", "en", "un", "una", "y", "o", "es", "por", "para", "con", "lo", "le", "te", "se", "mi", "tu", "su", "al"]);
/** What an offer is about: its content words, without the words that make it an offer. */
export const offerWords = (offer: string) => contentWords(offer).filter((w) => !OFFER_FILLER.has(w));
/** Whether a message can be about this offer: it quotes nothing, or what it quotes is the offer (part of it, or more around it). */
export function pointsAt(message: string, offer: string): boolean {
  const own = new Set(ownWords(message).split("\n"));
  const quoted = contentWords(message.split("\n").filter((l) => !own.has(l)).join("\n"));
  if (!quoted.length) return true;
  const words = offerWords(offer);
  return words.every((w) => quoted.includes(w)) || quoted.filter((w) => !OFFER_FILLER.has(w)).every((w) => words.includes(w));
}
/**
 * Whether a "no" turns this offer down. A short "no" does; a longer one only when it names the offer, since "no, it's
 * closer to 211" corrects the answer and says nothing about the offer that came with it.
 */
export function declines(message: string, offer: string): boolean {
  const said = spoken(message);
  if (!isNo(ownWords(said)) || inParts(said)) return false;
  const words = new Set(contentWords(said));
  return words.size <= 1 || offerWords(offer).some((w) => words.has(w));
}

export function buildRegisters(history: Session[], recentAnswerCount: number): Registers {
  const regs: Registers = { rules: [], results: [], recentAnswers: [], rejected: new Set(), updates: new Map() };
  const userTurns: { text: string; from: TurnRef; slots: string[] }[] = [];
  for (const session of history) {
    session.turns.forEach((turn, i) => {
      const from = { sessionId: session.id, turn: i };
      if (turn.role === "user") {
        for (const text of extractRules(turn.content)) regs.rules.push({ text, from });
        const before = session.turns[i - 1];
        if (before?.role === "assistant" && rejects(turn.content, before.content)) regs.rejected.add(refKey({ sessionId: session.id, turn: i - 1 }));
        linkUpdate(regs, userTurns, turn.content, from);
        userTurns.push({ text: turn.content, from, slots: slotsOf(ownWords(turn.content)) });
        return;
      }
      const result = resultOf(turn.content, from);
      if (result) regs.results.push(result);
      regs.recentAnswers.push({ text: firstLine(turn.content), from });
    });
  }
  // A rejected answer is never a result or a recent answer to lean on (nor an offer: loops.ts).
  const ok = (r: { from: TurnRef }) => !regs.rejected.has(refKey(r.from));
  regs.results = regs.results.filter(ok);
  const kept = regs.recentAnswers.filter(ok);
  regs.recentAnswers = recentAnswerCount > 0 ? kept.slice(-recentAnswerCount) : [];
  return regs;
}

export const sentencesOf = (text: string) =>
  text
    .split(/(?<=[.!?])\s+|\n+/)
    .map((s) => s.trim())
    .filter(Boolean);

/** Standing rules in one user message, each as its whole sentence so the scope ("for the tilde repo") comes with it. */
export function extractRules(text: string): string[] {
  return sentencesOf(ownWords(text)).filter((s) => RULE_ANYWHERE.test(s) || RULE_START.test(s));
}

/** Numbers outside list items, each with its sentence, and the headline when the turn makes it plain. */
function resultOf(text: string, from: TurnRef): Result | undefined {
  const prose = text
    .split("\n")
    .filter((l) => !LIST_LINE.test(l))
    .join("\n");
  const numbers: Num[] = [];
  let headline: Num | undefined;
  sentencesOf(prose).forEach((sentence, si) => {
    for (const m of sentence.matchAll(NUMBER)) {
      const num = { value: m[0].trim(), sentence: clip(sentence, 160) };
      numbers.push(num);
      if (!headline && ANSWER_LEAD.test(sentence.slice(0, m.index))) headline = num;
      if (!headline && si === 0 && APPROX_START.test(sentence) && numbers.length === 1) headline = num;
    }
  });
  if (!numbers.length) return undefined;
  return { headline: headline ?? (numbers.length === 1 ? numbers[0] : undefined), numbers, from };
}

function slotsOf(text: string): string[] {
  return Object.entries(SLOTS)
    .filter(([, re]) => re.test(text))
    .map(([name]) => name);
}

/**
 * Links an update to the turn it changes, when it's said: the latest earlier user turn with the same kind of value
 * (a date for "it's actually the 24th") that shares a word with it, else, for a message that is only a correction, the
 * nearest one a few turns back.
 * It never guesses past that: with no candidate, nothing is linked.
 */
export const isUpdate = (text: string) => UPDATE.test(text);

function linkUpdate(regs: Registers, earlier: { text: string; from: TurnRef; slots: string[] }[], text: string, from: TurnRef) {
  const own = ownWords(text);
  if (!UPDATE.test(own)) return;
  const slots = slotsOf(own);
  if (!slots.length) return;
  const words = new Set(contentWords(text));
  const window = earlier.slice(-20).reverse();
  const sameSlot = window.filter((e) => e.slots.some((s) => slots.includes(s)));
  const old = sameSlot.find((e) => contentWords(e.text).some((w) => words.has(w))) ?? (BARE_UPDATE.test(own) ? sameSlot.find((e) => window.indexOf(e) < 6) : undefined);
  if (!old || regs.updates.has(refKey(old.from))) return;
  regs.updates.set(refKey(old.from), { text: clip(text, 200), from, replaces: old.from });
}

function firstLine(text: string): string {
  const line = text.trim().split("\n")[0] ?? "";
  return clip(line, 240);
}

const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n - 3) + "..." : s);
