// The packet builder: every turn, a fresh context built from history for this one message.
// Order of work follows docs/architecture.md: gate, resolve, registers, search, filter, fit.

import type { Session, Turn, TurnRef } from "./chat.ts";
import { currentSession, SESSION_GAP, type Current } from "./log.ts";
import { Bm25, type Hit } from "./bm25.ts";
import { buildRegisters, isAck, isBundle, isSmallTalk, refKey, type Registers } from "./registers.ts";
import { resolve, type Resolution } from "./resolver.ts";
import { segmentKey, splitIntoSegments, type KeyDenoise, type Segment } from "./segments.ts";
import { extractNotes, groupNotes, groupWords, renderGroup, type Note } from "./notes.ts";
import type { PointerPick, Profile } from "./profiles.ts";
import { isTallyQuestion, SEG_GATE, tallySearch } from "./tally.ts";
import { unitProbability } from "./gate.ts";
import { contentWords, estimateTokens, type Stemmer } from "./text.ts";
import { lookupSymbols, type SymbolIndex, type SymbolItem } from "./symbols.ts";
import { aboutLine, closeStems, pickAbout, type AboutLine, type ExpandOptions } from "./about.ts";
import { cosine, type Embed } from "./embed.ts";
import { GIST_CUE, RULE_CUE } from "./lookback.ts";
import { timeDigest, timeWindow } from "./when.ts";
import { loopLines, maskTurns, rebuildLedger, turnLoops, updateLedger, type Ledger, type LoopsDue, type LoopState } from "./loops.ts";

export interface BuildPacketInput {
  history: Session[];
  message: string;
  profile: Profile;
  /** Set when the message continues an existing session; its latest turn rides along raw. */
  currentSessionId?: string;
  /**
   * When the message is sent. With no currentSessionId, the session with the newest turn is current (log.ts): live when
   * that turn is under 30 minutes old, and after a longer break its last turn still rides along raw, marked as old.
   */
  now?: Date;
  /**
   * The workspace's symbol index, when the caller has one. A message naming an identifier with exactly one definition
   * gets its path:line and signature, two or three get pointers, anything else gets no Code section.
   */
  code?: SymbolIndex;
  /** Standing rules the user turned off, word for word as the packet showed them. */
  mutedRules?: string[];
  /** A text embedder (embed.ts), for profiles that also judge units by cosine (profile.embedSim). Optional. */
  embed?: Embed;
  /** Evals only for now: embeds the message for embedding recall in place of `embed` (evals/loop/reply-adapter.ts). */
  embedQuery?: Embed;
  /** Evals only for now: extra words a turn carries in the keyword indexes only, never in what's shown or embedded (evals/loop/gap-sweep.ts). */
  indexTurn?: (content: string) => string;
  /** Notes the remember tool saved (notes.ts rememberNote). They go through the same section and bar as rule notes. */
  notes?: Note[];
  /**
   * The chat's offers ledger (loops.ts), with the user's taps. It's caught up with `history` here, in place, so the caller
   * saves it after the turn. Left out (the evals), it's built from the history.
   */
  offers?: Ledger;
  /**
   * `quiet` leaves out the lines that bring loops back, and nothing takes up the main chat's offers, for a side thread,
   * which stays on its one topic; archived material the user started fresh on stays hidden.
   */
  loops?: { quiet?: boolean };
}

/** One retrieved unit of history in the packet, with the labels the model sees. */
export interface PacketSegment {
  sessionId: string;
  date?: string;
  start: number;
  end: number;
  confidence: number;
  why: string;
}

/** A medium-confidence unit shown as one line (P15): the reader runs `query` through search_history to open it. */
export interface PacketPointer extends PacketSegment {
  query: string;
}

export interface Packet {
  /** The packet as the model reads it. */
  text: string;
  /**
   * The packet without its search output (retrieved units, pointers, the not-found line): the notice, rules, registers,
   * code and notes. With profile.packetAs "tools" this is the block, and the search arrives as a real search_history call.
   */
  head: string;
  tokens: number;
  /** Recent turns that ride along raw after the packet. */
  recentTurns: Turn[];
  resolution: Resolution;
  retrieved: boolean;
  segments: PacketSegment[];
  /** The about-you lines in the packet (about.ts, profile.about). */
  about: AboutLine[];
  /** Units shown as one-line pointers, not whole (profile.pointerGate). */
  pointers: PacketPointer[];
  /** Interest notes shown, newest value of each topic first. Their source turns stay reachable by search. */
  notes: Note[];
  /** Definitions in the Code section: a signature for a single match, pointers otherwise. */
  code: SymbolItem[];
  /** Standing rules shown, word for word, so a front end can echo them and offer undo (mutedRules). */
  rules: string[];
  /** Open loops this packet brings back or recaps, and archived turns it keeps out (loops.ts). */
  loops: LoopsDue;
}

/** Mentions the search tool only when the model has one, so no arm is told about a tool it can't use. */
export const HISTORY_NOTICE = (since: string, canSearch = true, recallHint = false) =>
  `Earlier chat history${since ? ` (since ${since})` : ""} was left out to fit.${canSearch ? ` The search_history tool can reach all of it.${recallHint ? ` ${RECALL_HINT}` : ""}` : ""}`;
/** When to call the recall tool, said in the history notice when the profile's recallHint is on. */
export const RECALL_HINT = "If you need things from it that you don't have, call recall once with a list of everything you're missing, before you answer.";
export const TRUST_NOTE = (canSearch = true) =>
  `This packet is a best guess at what's relevant. Don't rely on anything in it that looks wrong${canSearch ? "; use the tools instead" : ""}.`;

/**
 * What the packet builder reads for one message before it searches: the turns riding along raw, the registers as this
 * turn sees them, and the offers "go" and "do all that" take up. The packet and the lookup tools (lookups.ts) both start
 * from this, so a tool's answer matches what the packet shows.
 */
export interface TurnView {
  current?: Session;
  /** Milliseconds since the current session's last turn when that's 30 minutes or more (a break), else 0. */
  away: number;
  /** Where the raw turns start in the current session. */
  recentStart: number;
  recentTurns: Turn[];
  registers: Registers;
  /** What "go" and "do all that" take up: the open offers of the newest reply that still has any, from any session or day. */
  bound: LoopState[];
  /** That reply and every turn after it, oldest first: taking an offer up means it with whatever was said since. */
  span: TurnRef[];
  /** Every offer still open, newest first, for read_registers. */
  openOffers: LoopState[];
  /** Open loops this turn brings back or recaps, and archived turns it keeps out (loops.ts). */
  due: LoopsDue;
  /** The history with the turns of archived offers the user started fresh on masked out (the rest of their units kept). */
  history: Session[];
}

export function turnView({ history: full, message, profile, currentSessionId, now, mutedRules = [], offers, loops: marks = {}, notes = [] }: BuildPacketInput): TurnView {
  const live = currentOf(full, currentSessionId, now);
  const current = live?.session;
  // After a break the chat's last turn still rides along, so "it" has something to point at, marked as old.
  const away = live && live.idle >= SESSION_GAP ? live.idle : 0;
  const recentStart = !current
    ? 0
    : away
      ? Math.max(0, current.turns.length - Math.min(profile.rawTurns, AFTER_BREAK_TURNS))
      : topicStart(current.turns, Math.max(0, current.turns.length - profile.rawTurns), profile.topicTokens ?? 0, profile.stemmer);
  const recentTurns = current ? current.turns.slice(recentStart) : [];
  const registers = buildRegisters(full, profile.recentAnswers);
  const ledger = offers ? updateLedger(offers, full) : rebuildLedger(full);
  // After a break the message starts a new session (sessionsOf's rule), so it's a natural break for open loops even
  // though the last turn still rides along.
  const tracked = turnLoops(ledger, full, message, away ? undefined : (current?.id ?? currentSessionId));
  const due: LoopsDue = marks.quiet ? { mention: [], lastCall: [], circled: [], hidden: tracked.due.hidden } : tracked.due;
  // Archived offers the user started fresh on: their two turns are masked from here on, the rest of their units kept.
  const history = maskTurns(full, due.hidden);
  const isRecent = (ref: TurnRef) => ref.sessionId === current?.id && ref.turn >= recentStart;
  // "It" points at something just said, so only results from the recent turns count.
  registers.results = registers.results.filter((r) => isRecent(r.from));
  // Only answers from this chat count, and ones already riding along raw don't need repeating.
  registers.recentAnswers = registers.recentAnswers.filter((a) => a.from.sessionId === current?.id && !isRecent(a.from));
  // Rules the look-back saved join the ones the word cues found, unless one already has the same words.
  for (const n of notes) if (n.cue === RULE_CUE && !registers.rules.some((r) => r.text === n.value)) registers.rules.push({ text: n.value, from: n.from });
  registers.rules = registers.rules.filter((r) => !mutedRules.includes(r.text));
  // A side thread stays on its one topic: nothing said there takes up the main chat's offers.
  const bound = marks.quiet ? [] : tracked.bound;
  const span = marks.quiet ? [] : tracked.span;
  return { current, away, recentStart, recentTurns, registers, bound, span, openOffers: tracked.open, due, history };
}

/** What the resolver makes of a message in this turn's view. */
export const resolveIn = (view: TurnView, message: string): Resolution => resolve(message, view.recentTurns, view.registers, view.bound, view.current?.turns ?? []);

/** Said above the offer's reply and the turns after it, when the message takes an offer up. */
export const TAKING_UP = "The offer being taken up, and everything said since it, word for word (oldest first; what was asked or changed since is part of it):";

/**
 * The lines for the offer the message takes up: the reply that made it and every turn after it, except those riding
 * along raw, within `room` tokens. The reply stays; the oldest turns after it go first; a reply too long alone is cut.
 */
function takingUpLines(view: TurnView, message: string, room: number, isRecent: (ref: TurnRef) => boolean): string[] {
  if (!view.bound.length || !(isAck(message) || isBundle(message))) return [];
  const lines = view.span
    .filter((r) => !isRecent(r))
    .flatMap((r) => {
      const t = view.history.find((s) => s.id === r.sessionId)?.turns[r.turn];
      return t ? [`${t.role} [${passageKey(r.sessionId, r.turn, t)}]: ${t.content}`] : [];
    });
  const cost = () => estimateTokens(["", TAKING_UP, ...lines].join("\n"));
  while (lines.length > 1 && cost() > room) lines.splice(1, 1);
  if (lines.length && cost() > room) lines[0] = lines[0]!.slice(0, Math.max(0, Math.floor((room - estimateTokens(`\n${TAKING_UP}\n…`)) * 3.5))) + "…";
  return lines.length && cost() <= room ? ["", TAKING_UP, ...lines] : [];
}

/** The packet's line for a resolution, the same one the resolve_reference tool gives. None when there was nothing to resolve. */
export function resolutionLine(resolution: Resolution): string | undefined {
  if (resolution.status === "resolved") return `Reference resolved: ${resolution.reason}.`;
  if (resolution.status === "unsure") return `Reference unclear: ${resolution.reason}. Check before assuming.`;
  return undefined;
}

/** A turn's ID as the packet shows it: every line from a message carries one, so the reader can read around it. */
export const keyOf = (history: readonly Session[], r: TurnRef) => passageKey(r.sessionId, r.turn, history.find((s) => s.id === r.sessionId)?.turns[r.turn]);

/** A standing rule as the packet lists it. */
export const ruleLine = (history: Session[], r: { text: string; from: TurnRef }) => `- [${keyOf(history, r.from)}] "${r.text}" (${label(history, r.from)})`;

/** @param view this turn's view, when the caller already built it (messagePrompt does, to share it with the tools). */
export function buildPacket(input: BuildPacketInput, view: TurnView = turnView(input)): Packet {
  const { message, profile, code, embed, notes = [] } = input;
  const { current, away, recentStart, recentTurns, registers, due, history } = view;
  const isRecent = (ref: TurnRef) => ref.sessionId === current?.id && ref.turn >= recentStart;
  const resolution = resolveIn(view, message);

  const canSearch = profile.maxToolRounds > 0;
  const hasOlder = recentStart > 0 || history.some((s) => s.id !== current?.id && s.turns.length);
  const head: string[] = [HISTORY_NOTICE(earliestDate(history), canSearch, profile.recallHint)];
  if (away && recentTurns.length) head.push(AFTER_BREAK(away));
  // The last reply rides along raw without the message it answered: alone, what that message settled ("locked in: $8
  // flat") reads to the model as something it made up.
  const asked = recentTurns[0]?.role === "assistant" && recentStart > 0 ? current!.turns[recentStart - 1] : undefined;
  if (asked?.role === "user") head.push(ANSWERED(passageKey(current!.id, recentStart - 1, asked), asked.content));
  if (profile.trustNote) head.push(TRUST_NOTE(canSearch));
  if (profile.standingRules !== false && registers.rules.length) {
    head.push("", "Standing rules from the user, word for word:");
    for (const r of registers.rules) head.push(ruleLine(history, r));
  }
  const resolved = resolutionLine(resolution);
  if (resolved) head.push("", resolved);
  if (registers.recentAnswers.length) {
    head.push("", RECENT_ANSWERS);
    for (const a of registers.recentAnswers) head.push(`- [${keyOf(history, a.from)}] ${a.text}`);
  }
  head.push(...loopLines(due));
  head.push(...takingUpLines(view, message, profile.packetTokens - estimateTokens(head.join("\n") + `\n\n${RETRIEVED}`), isRecent));

  // "Thanks!!", "lol" and a "go" with nothing on offer need no lookup.
  const gateOpen = !profile.gate || resolution.status !== "none" || (contentWords(message).length > 0 && !isAck(message) && !isSmallTalk(message));
  // Every character of the final text is counted, joins and the section line included, so the packet can't pass its ceiling.
  let budget = profile.packetTokens - estimateTokens(head.join("\n") + `\n\n${RETRIEVED}`);
  // Code is its own source with its own exactness rule, so it sits behind no history bar; it spends the same budget.
  const symbols = code ? lookupSymbols(message, code, { blockTokens: 0, packetTokens: budget - estimateTokens(`\n\n${CODE}\n`), shape: "signature" }) : undefined;
  const codeLines = symbols?.text ? ["", CODE, symbols.text] : [];
  budget -= estimateTokens(codeLines.join("\n"));
  const chosen: { segment: Segment; hit: Hit<Segment>; confidence: number; medium: boolean; p: number; sim?: number }[] = [];
  const pointed: { segment: Segment; hit: Hit<Segment>; confidence: number; query: string; line: string }[] = [];
  // A pointer is only worth its line when the reader can open it.
  const pointing = canSearch && profile.pointerGate > 0;
  let idfOf = (_: string) => 0;
  const noteLines: string[] = [];
  const shownNotes: Note[] = [];
  let about: AboutLine[] = [];

  // The look-back's gists, one line per stretch of past chat, oldest first: the whole arc for "what did I bring up, in
  // order" and "sum up my progress", which no single retrieved piece answers. Taken before the retrieved pieces, like
  // the code lines, so a full packet can't squeeze it out. Over the cap, evenly spaced lines stay.
  const timeline = gateOpen && profile.timeline ? timelineLines(history, notes, Math.min(profile.timeline, budget - estimateTokens(`\n\n${TIMELINE}\n`))) : [];
  if (timeline.length) budget -= estimateTokens(["", "", TIMELINE, ...timeline].join("\n"));

  if (gateOpen) {
    const seen = new Set<string>();
    const { hits, idf } = searchUnits(history, resolution.query, profile.segmentTokens, current?.id, recentStart, profile.stemmer, profile.gateKey, expandOf(profile, embed, input.indexTurn));
    idfOf = idf;
    // Embedding gate: the message's cosine to a unit (whole, or its best turn) vetoes units under embedFloor and, when the
    // weights carry one more entry than the search's features, is one more unit-gate feature.
    const sim = embed && profile.embedSim ? unitSimilarity(embed, resolution.query, profile.embedSim) : undefined;
    if (sim && hits.length && (profile.unitWeights?.length ?? 0) > hits[0]!.features.length + 1) for (const h of hits) h.features = [...h.features, sim(h.hit.item)];
    // The absolute bar asks whether history holds anything strong enough to answer at all. It judges the best unit
    // only: per unit, it cut the weaker second piece multi-session questions need (P02 dev sweep).
    const found = hits.some((h) => h.score >= profile.minScore);
    // What the user has said about themselves (about.ts): short dated lines, ahead of whole chats so a counting or
    // "which came first" question sees every piece. Behind the same bar as the notes, so they can't fill a packet that
    // should be empty ("good morning!" sharing a word with an old line).
    if (found && embed && profile.about) {
      about = pickAbout(history, resolution.query, embed, { ...profile.about, tokens: Math.min(profile.about.tokens, budget - estimateTokens(`\n\n${ABOUT}\n`)), stemmer: profile.stemmer, skip: isRecent });
      if (about.length) budget -= estimateTokens(["", "", ABOUT, ...about.map(aboutLine)].join("\n"));
    }
    // Notes by their words come in only behind the same bar, and only when they cover enough of the message's weight.
    // Notes by meaning don't wait for the history: "tell me about my dog" shares no word with the chat that named the
    // corgi, and the note's floor already keeps small talk out ("good morning!" scores 0.09 against a 0.25 floor).
    if (profile.noteCoverage > 0) {
      const words = [...new Set(contentWords(resolution.query, profile.stemmer))];
      const total = words.reduce((a, w) => a + idf(w), 0);
      const all = groupNotes(extractNotes(history, isRecent, notes.filter((n) => n.cue !== RULE_CUE && n.cue !== GIST_CUE)));
      const byWords = (found ? all : [])
        .map((g) => ({ g, hit: words.filter((w) => groupWords(g, profile.stemmer).has(w)) }))
        // One shared word is chance ("good morning!" fully covered by "morning walks in the park"), so it takes two.
        .filter(({ hit }) => hit.length >= MIN_NOTE_WORDS)
        .map(({ g, hit }) => ({ g, cover: hit.reduce((a, w) => a + idf(w), 0) / total }))
        .filter((x) => x.cover >= profile.noteCoverage)
        .sort((a, b) => b.cover - a.cover)
        .slice(0, MAX_NOTE_GROUPS)
        .map((x) => x.g);
      // A preference rarely shares the message's words ("prefer AI tools for the first edits" for "how should I approach
      // editing?"), so the closest notes by meaning come in too.
      const q = embed && profile.noteRecall ? embed(resolution.query) : undefined;
      const byMeaning = q
        ? all
            .filter((g) => !byWords.includes(g))
            .map((g) => ({ g, sim: cosine(q, embed!(renderGroup(g))) }))
            .filter((x) => x.sim >= profile.noteRecall!.floor)
            .sort((a, b) => b.sim - a.sim)
            .slice(0, profile.noteRecall!.k)
            .map((x) => x.g)
        : [];
      for (const g of [...byWords, ...byMeaning]) {
        const line = renderGroup(g, (r) => keyOf(history, r));
        const cost = estimateTokens(`\n${noteLines.length ? "" : `\n${NOTES}\n`}${line}`);
        if (cost > budget) continue;
        budget -= cost;
        noteLines.push(line);
        shownNotes.push(...g.notes);
      }
    }
    // Counting questions take one small piece per matching user turn instead of whole segments (see tally.ts).
    const tally = found && profile.tallyPieces > 0 && isTallyQuestion(message);
    const ranked: { hit: Hit<Segment>; confidence: number; features?: number[] }[] = !found
      ? []
      : tally
        ? tallySearch(history, resolution.query, current?.id, recentStart, hits, profile.unitWeights, profile.stemmer).slice(0, profile.tallyPieces)
        : hits;
    // A tally piece is judged by the best unit-gate probability of a segment holding its turn (or by an eval's logistic).
    const gate = tally ? profile.tallyGate : profile.unitGate;
    const probability = (f: number[]) =>
      !tally ? unitProbability(f, profile.unitWeights) : profile.tallyWeights ? unitProbability(f, profile.tallyWeights) : f[SEG_GATE]!;
    // relGate / relSim (evals only): a unit must also reach that share of the best candidate's gate probability or
    // cosine, so a long tail of weak units can't ride in behind one strong one.
    const pTop = profile.relGate ? Math.max(0, ...ranked.map(({ features }) => (features && gate > 0 ? probability(features) : 1))) : 0;
    const sTop = profile.relSim && sim ? Math.max(0, ...ranked.map(({ hit }) => sim(hit.item))) : 0;
    // gapCut (evals only): sort the candidates' gate probabilities and cut at the first drop to under gapCut of the one
    // before it, so the units past the knee stay out (largest-gap truncation, with no buffer after the knee).
    let pCut = 0;
    if (profile.gapCut) {
      const ps = ranked.map(({ features }) => (features && gate > 0 ? probability(features) : 1)).filter((p) => p >= gate).sort((a, b) => b - a);
      const knee = ps.findIndex((p, i) => i > 0 && p < profile.gapCut! * ps[i - 1]!);
      if (knee > 0) pCut = ps[knee - 1]!;
    }
    for (const { hit, confidence, features } of ranked) {
      // The budget is a ceiling, not a target: weak matches stay out even when there's room.
      if (confidence < profile.minConfidence) continue;
      const p = features && gate > 0 ? probability(features) : 1;
      if (p < gate || p < (profile.relGate ?? 0) * pTop || p < pCut) continue;
      const s = sim?.(hit.item);
      if (s !== undefined && (profile.embedFloor ?? 0) > 0 && s < profile.embedFloor!) continue;
      if (s !== undefined && s < (profile.relSim ?? 0) * sTop) continue;
      // The same exchange saved twice only needs to come in once.
      const text = hit.item.turns.map((t) => t.content).join("\n");
      if (seen.has(text)) continue;
      const cost = estimateTokens("\n" + renderSegment(hit.item, registers, confidence, hit.matched, history));
      // Whole units only: a unit that doesn't fit is skipped, never trimmed.
      if (cost > budget) continue;
      seen.add(text);
      budget -= cost;
      // A medium unit whose best turn reads very close to the message stays whole (pointerPromote).
      const promoted = s !== undefined && profile.pointerPromote !== undefined && s >= profile.pointerPromote;
      chosen.push({ segment: hit.item, hit, confidence, medium: pointing && !tally && p < profile.pointerGate && !promoted, p, sim: s });
    }
    // A hit on a question brings its answer, since the value is in the reply, not the question. When a unit ends on a
    // user turn, the unit right after it in that session (which opens with the reply) comes in too, if it fits.
    // Tally mode wants one piece per turn, not the long answers, so it skips this.
    for (const c of tally || !profile.answerFollows ? [] : [...chosen]) {
      if (c.segment.turns.at(-1)?.role !== "user") continue;
      const session = history.find((s) => s.id === c.segment.sessionId)!;
      const searchable = session.id === current?.id ? { ...session, turns: session.turns.slice(0, recentStart) } : session;
      const next = splitIntoSegments(searchable, profile.segmentTokens).find((s) => s.start === c.segment.end + 1 && s.turns[0]?.role === "assistant");
      if (!next) continue;
      const text = next.turns.map((t) => t.content).join("\n");
      const cost = estimateTokens("\n" + renderSegment(next, registers, c.confidence, c.hit.matched, history));
      if (seen.has(text) || cost > budget) continue;
      seen.add(text);
      budget -= cost;
      chosen.push({ segment: next, hit: { item: next, score: 0, matched: c.hit.matched }, confidence: c.confidence, medium: false, p: c.p });
    }
  }

  // Pointer tier (P15): the units above were picked exactly as before, at whole cost, so the pointer tier can't let in
  // a unit that wouldn't have come in whole. Medium ones then shrink to a line, up to what the reader can
  // open, in pointerPick order; past that they drop. A unit shorter than its pointer stays whole.
  // A medium unit reading too far from the message drops instead of taking a pointer line (pointerFloor), even one
  // shorter than its pointer.
  const far = (c: (typeof chosen)[number]) => profile.pointerFloor !== undefined && c.sim !== undefined && c.sim < profile.pointerFloor;
  const medium = chosen
    .map((c, rank) => ({ c, rank, query: "", line: "" }))
    .filter((m) => m.c.medium && !far(m.c))
    .filter((m) => {
      m.query = pointerQuery(m.c.segment, idfOf, profile.stemmer);
      m.line = renderPointer(m.c.segment, m.query);
      return estimateTokens(`\n${m.line}`) < estimateTokens("\n" + renderSegment(m.c.segment, registers, m.c.confidence, m.c.hit.matched, history));
    });
  const kept = pickPointers(medium.map((m) => ({ rank: m.rank, p: m.c.p, sim: m.c.sim })), profile.pointerPick ?? "rank", profile.maxPointers);
  for (const m of medium) if (kept.has(m.rank)) pointed.push({ ...m.c, query: m.query, line: m.line });
  const gone = new Set([...medium.map((m) => m.c), ...chosen.filter((c) => c.medium && far(c))]);
  for (let i = chosen.length - 1; i >= 0; i--) if (gone.has(chosen[i]!)) chosen.splice(i, 1);

  // Embedding recall: BM25 scores shared words only, so "how many siblings do I have" never ranks "I bought my sister
  // a necklace". The user turns reading closest to the message by cosine come in too, up to embedRecall.k of them over its floor,
  // and only when the BM25 units found something (evals/loop/embed-recall.ts: on dev +8.5 all-evidence on claude for about 400 tokens).
  // Every user turn is embedded once: fileEmbedder caches per text, so later messages pay only the cosines.
  if (gateOpen && embed && profile.embedRecall && (chosen.length || pointed.length)) {
    const q = (input.embedQuery ?? embed)(resolution.query);
    const covered = (sid: string, t: number) => [...chosen, ...pointed].some((c) => c.segment.sessionId === sid && t >= c.segment.start && t <= c.segment.end);
    const near = history
      .flatMap((session) => session.turns.map((turn, t) => ({ session, turn, t })))
      .filter(({ session, turn, t }) => turn.role === "user" && !(session.id === current?.id && t >= recentStart) && !covered(session.id, t))
      .map((x) => ({ ...x, sim: cosine(q, embed(x.turn.content)) }))
      .filter((x) => x.sim >= profile.embedRecall!.floor)
      .sort((a, b) => b.sim - a.sim)
      .slice(0, profile.embedRecall.k);
    const seen = new Set(chosen.map((c) => c.segment.turns.map((t) => t.content).join("\n")));
    for (const { session, turn, t, sim } of near) {
      if (seen.has(turn.content)) continue;
      const segment: Segment = { sessionId: session.id, date: session.date, start: t, end: t, turns: [turn] };
      const hit = { item: segment, score: 0, matched: ["similar meaning"] };
      const cost = estimateTokens("\n" + renderSegment(segment, registers, sim, hit.matched, history));
      if (cost > budget) continue;
      seen.add(turn.content);
      budget -= cost;
      chosen.push({ segment, hit, confidence: sim, medium: false, p: 1, sim });
    }
  }

  // A message that names a time ("yesterday", "2 hours ago") and whose words matched nothing gets that stretch's digest.
  const window = gateOpen && input.now && !chosen.length && !pointed.length ? timeWindow(message, input.now) : undefined;
  const digest = window ? timeDigest(history, window, Math.min(budget, searchBudget(profile))) : [];
  // Oldest first reads like the chat did, and keeps dates in order for "how long ago" questions.
  chosen.sort((a, b) => order(history, a.segment).localeCompare(order(history, b.segment)));
  pointed.sort((a, b) => order(history, a.segment).localeCompare(order(history, b.segment)));
  const body = chosen.map((c) => renderSegment(c.segment, registers, c.confidence, c.hit.matched, history));
  const headLines = [...head, ...codeLines, ...(noteLines.length ? ["", NOTES, ...noteLines] : []), ...(about.length ? ["", ABOUT, ...about.map(aboutLine)] : []), ...(timeline.length ? ["", TIMELINE, ...timeline] : []), ...digest];
  const text = [
    ...headLines,
    ...(body.length ? ["", RETRIEVED, ...body] : []),
    ...(pointed.length ? ["", POINTERS, ...pointed.map((p) => p.line)] : []),
    ...(gateOpen && profile.notFound && hasOlder && !body.length && !pointed.length && !noteLines.length && !codeLines.length && !about.length && !timeline.length && !digest.length ? notFoundLine(message) : []),
  ].join("\n");
  const shown = ({ segment, hit, confidence }: Pick<(typeof chosen)[number], "segment" | "hit" | "confidence">): PacketSegment => ({
    sessionId: segment.sessionId,
    date: segment.date,
    start: segment.start,
    end: segment.end,
    confidence: round(confidence),
    why: `matched ${hit.matched.slice(0, 3).join(", ")}`,
  });

  return {
    text,
    head: headLines.join("\n"),
    tokens: estimateTokens(text),
    recentTurns,
    resolution,
    retrieved: gateOpen,
    segments: chosen.map(shown),
    pointers: pointed.map((p) => ({ ...shown(p), query: p.query })),
    notes: shownNotes,
    about,
    code: symbols?.items ?? [],
    rules: profile.standingRules !== false ? registers.rules.map((r) => r.text) : [],
    loops: due,
  };
}

/**
 * Which medium units become pointers (the rest drop): the first `cap` by search rank, by gate probability, by the
 * embedding veto's best-turn cosine, or by the sum of their places in those two orders ("mix"). Returns the ranks kept.
 * Without a cosine, "cosine" and "mix" fall back to rank.
 */
export function pickPointers(units: { rank: number; p: number; sim?: number }[], pick: PointerPick, cap: number): Set<number> {
  const by = (f: (u: (typeof units)[number]) => number) => {
    const place = new Map([...units].sort((a, b) => f(b) - f(a) || a.rank - b.rank).map((u, i) => [u.rank, i]));
    return (u: (typeof units)[number]) => place.get(u.rank)!;
  };
  const hasSim = units.every((u) => u.sim !== undefined);
  const gate = by((u) => u.p);
  const cos = by((u) => u.sim ?? 0);
  const key =
    pick === "gate" ? gate : pick === "cosine" && hasSim ? cos : pick === "mix" && hasSim ? (u: (typeof units)[number]) => gate(u) + cos(u) : (u: (typeof units)[number]) => u.rank;
  return new Set([...units].sort((a, b) => key(a) - key(b) || a.rank - b.rank).slice(0, Math.max(0, cap)).map((u) => u.rank));
}

/**
 * Units ranked by fusing two BM25 rankings. Confidence is the unit's best score as a share of the top score
 * in either ranking, so it says how close a unit comes to the best match. Score is its best score as a share of
 * the most any unit could score on the query: absolute, so a weak best match shows as weak. Features feed the unit gate (gate.ts).
 */
export function searchUnits(history: Session[], query: string, segmentTokens: number, currentId?: string, recentStart = 0, stemmer: Stemmer = "suffix", gateKey: KeyDenoise = "", extras: SearchExtras = {}) {
  const { embed, expand, prf, embedList, indexTurn } = extras;
  const indexed = (t: Turn) => (indexTurn ? indexTurn(t.content) : t.content);
  // Each unit is indexed two ways, all its words and the user's words alone, then the rankings are fused.
  const all = new Bm25<Segment>();
  const user = new Bm25<Segment>();
  // P26 gate keys: with gateKey set, a third all-words index on the denoised text feeds the absolute score (the minScore
  // bar and the gate's absolute features) while ranking stays on the full text.
  const key = gateKey ? new Bm25<Segment>() : all;
  const length = new Map<Segment, number>();
  const texts: string[] = [];
  for (const session of history) {
    // Turns already riding along raw don't need retrieving, but every turn before them does, so the cut comes before segmenting.
    const searchable = session.id === currentId ? { ...session, turns: session.turns.slice(0, recentStart) } : session;
    for (const seg of splitIntoSegments(searchable, segmentTokens)) {
      const text = seg.turns.map(indexed).join("\n");
      if (expand && embed) texts.push(text);
      const words = contentWords(text, stemmer);
      length.set(seg, words.length);
      all.add(seg, words);
      if (key !== all) key.add(seg, contentWords(segmentKey(session, seg, gateKey, (t) => contentWords(t, stemmer)), stemmer), gateKey.includes("fulllen") ? words.length : undefined);
      user.add(seg, contentWords(seg.turns.filter((t) => t.role === "user").map(indexed).join("\n"), stemmer));
    }
  }
  const words = contentWords(query, stemmer);
  const terms = [...new Set(words)];
  let extra: Map<string, number> | undefined;
  if (expand && embed) {
    const n = Math.max(1, length.size);
    // maxDf: only the message's words the history rarely or never uses get stretched.
    const asked = expand.maxDf === undefined ? query : query.toLowerCase().split(/[^a-z0-9]+/).filter((w) => {
      const stem = contentWords(w, stemmer)[0];
      return stem && Math.exp(all.idf(stem)) - 1 >= (n + 1) / (expand.maxDf! * n + 0.5) - 1;
    }).join(" ");
    extra = asked ? closeStems(asked, texts, embed, expand, stemmer) : undefined;
    if (extra && expand.weight !== undefined) for (const [w, s] of extra) extra.set(w, s * expand.weight);
  }
  if (prf) {
    // The plain search's top units lend their rarest words, unless they're already asked.
    const top = all.search(words, prf.docs);
    const pool = new Map<string, number>();
    for (const h of top) for (const w of new Set(contentWords(h.item.turns.map((t) => t.content).join("\n"), stemmer))) if (!terms.includes(w)) pool.set(w, all.idf(w));
    extra = new Map(extra);
    for (const [w] of [...pool].sort((a, b) => b[1] - a[1]).slice(0, prf.terms)) extra.set(w, Math.max(extra.get(w) ?? 0, prf.weight));
  }
  const lists = [all.search(words, Infinity, extra), user.search(words, Infinity, extra)];
  const ceilings = [key.ceiling(words), user.ceiling(words)];
  const plain = expand?.plainBar && extra;
  const keyHits = key === all ? (plain ? new Map(all.search(words).map((h) => [h.item, h])) : undefined) : new Map(key.search(words, Infinity, plain ? undefined : extra).map((h) => [h.item, h]));
  const plainUser = plain ? new Map(user.search(words).map((h) => [h.item, h])) : undefined;
  // "+matched" also takes the matched-share features from the denoised key (plus the user index).
  const userMatched = new Map(lists[1]!.map((h) => [h.item, h.matched]));
  const gateMatched = (hit: Hit<Segment>) =>
    keyHits && gateKey.includes("matched") ? [...new Set([...(keyHits.get(hit.item)?.matched ?? []), ...(userMatched.get(hit.item) ?? [])])] : hit.matched;
  const share = new Map<Segment, number>();
  const absolute = new Map<Segment, number>();
  const ranks = lists.map((list) => new Map(list.map((h, r) => [h.item, r])));
  lists.forEach((list, i) => {
    for (const h of list) {
      share.set(h.item, Math.max(share.get(h.item) ?? 0, h.score / list[0]!.score));
      const score = i === 0 && keyHits ? (keyHits.get(h.item)?.score ?? 0) : plainUser ? (plainUser.get(h.item)?.score ?? 0) : h.score;
      absolute.set(h.item, Math.max(absolute.get(h.item) ?? 0, score / ceilings[i]!));
    }
  });
  const topAbsolute = Math.max(0, ...absolute.values());
  const top5 = lists.map((l) => new Set(l.slice(0, 5).map((h) => h.item)));
  const agreement = [...top5[0]!].filter((x) => top5[1]!.has(x)).length / 5;
  const idfAll = terms.reduce((a, t) => a + all.idf(t), 0) || 1;
  // embedList: units by their best user turn's cosine to the message, as a third ranking in the fusion only.
  const third: Hit<Segment>[] = [];
  if (embedList && embed) {
    const q = embed(query);
    for (const seg of length.keys()) {
      const own = seg.turns.filter((t) => t.role === "user");
      if (own.length) third.push({ item: seg, score: Math.max(...own.map((t) => cosine(q, embed(t.content)))), matched: [] });
    }
    third.sort((a, b) => b.score - a.score).splice(embedList.k);
  }
  const hits = fuse(...lists, third).map((hit) => {
    const rank = (i: number) => (ranks[i]!.has(hit.item) ? 1 / (1 + ranks[i]!.get(hit.item)!) : 0);
    const features = [
      absolute.get(hit.item)!,
      topAbsolute,
      share.get(hit.item)!,
      rank(0),
      rank(1),
      agreement,
      gateMatched(hit).reduce((a, t) => a + all.idf(t), 0) / idfAll,
      gateMatched(hit).length / (terms.length || 1),
      Math.log(1 + (length.get(hit.item) ?? 0)),
      Math.log(1 + terms.length),
    ];
    return { hit, confidence: share.get(hit.item) ?? 0, score: absolute.get(hit.item) ?? 0, features: features.map((f) => f ?? 0) };
  });
  // Rarest words first, so the "matched" label shows what actually tied the unit to the message, not filler.
  for (const { hit } of hits) hit.matched = [...hit.matched].sort((a, b) => all.idf(b) - all.idf(a));
  return { hits, idf: (w: string) => all.idf(w) };
}

/** Evals-only search extras (profile.queryExpand, profile.searchExtras): word expansion, pseudo-relevance feedback, a cosine ranking. */
export interface SearchExtras {
  embed?: Embed;
  expand?: ExpandOptions;
  prf?: { docs: number; terms: number; weight: number };
  embedList?: { k: number };
  indexTurn?: (content: string) => string;
}
const expandOf = (profile: Profile, embed?: Embed, indexTurn?: (content: string) => string): SearchExtras => ({ embed, expand: profile.queryExpand, ...profile.searchExtras, indexTurn });

/** The message's cosine to a unit, memoized per unit: the whole unit's text, or its best turn's ("maxsim"). */
export function unitSimilarity(embed: Embed, query: string, mode: "segment" | "maxsim") {
  const q = embed(query);
  const memo = new Map<Segment, number>();
  return (seg: Segment): number => {
    let s = memo.get(seg);
    if (s === undefined) {
      s = mode === "maxsim" ? Math.max(...seg.turns.map((t) => cosine(q, embed(t.content)))) : cosine(q, embed(seg.turns.map((t) => t.content).join("\n")));
      memo.set(seg, s);
    }
    return s;
  };
}

/** One search_history result: the unit, its labels, and whether the tool vouches for it. */
export interface SearchResult {
  segment: Segment;
  confidence: number;
  matched: string[];
  /** False when the packet would have left the unit out; the tool then shows it marked low confidence. */
  strong: boolean;
  /** The query's cosine to the unit, when an embedder judged it. */
  sim?: number;
}

/**
 * The search_history tool: the same fused search the packet uses, so a better ranking helps both. Where the packet
 * abstains, the tool still answers: a unit the packet would leave out comes back marked low confidence. With an embedder,
 * that includes the packet's embedding veto (embedFloor): on dev it marked no evidence hit low on either profile.
 */
export function searchHistory(history: Session[], query: string, profile: Profile, embed?: Embed, skip?: SearchSkip): string {
  const results = searchResults(history, query, profile, embed, skip);
  if (!results.length) return "No matches.";
  const registers = buildRegisters(history, profile.recentAnswers);
  return results
    .map(({ segment, confidence, matched, strong }) => {
      const text = renderSegment(segment, registers, confidence, matched, history);
      return strong ? text : text.replace("\n", " · low confidence, likely not what you asked about\n");
    })
    .join("\n\n");
}

/**
 * The name a passage shows for a turn: the 4-character tag that ends its turn ID ("chrz" of 20261108-201400000-chrz),
 * a few tokens where the whole ID is about ten, or for a turn without one (the evals' benchmark chats) an opaque hash
 * of its place, since session ids there can name the answer. readTurns takes the tag or the whole ID.
 */
export function passageKey(sessionId: string, index: number, turn?: { id?: string }): string {
  if (turn?.id) return turn.id.slice(turn.id.lastIndexOf("-") + 1);
  const text = `${sessionId}\u0000${index}`;
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193) >>> 0;
  return `t${h.toString(36)}`;
}

/**
 * A range read: turns around one (`around`, with `before` and `after`, 3 each by default), or `from` one `to` another.
 * `from` and `to` also take a date and time ("2026/12/01 14:30", "2026-12-01", ISO with a zone). A date alone in `from`
 * starts at the day's first turn, in `to` ends at its last. An empty `from` starts at the earliest turn, an empty or
 * missing `to` ends at the latest. That reaches a stretch of chat no words would find.
 */
export interface TurnRange {
  around?: string;
  before?: number;
  after?: number;
  from?: string;
  to?: string;
}

/**
 * The moment a date string names, in ms; undefined when it names none. Without a zone it's local time, as the session
 * labels are (log.ts timeLabel). `end` makes it the end of what it names: a day's last moment, an hour's, a minute's.
 */
export function whenOf(text: string | undefined, end = false): number | undefined {
  const m = text?.match(/^\s*(\d{4})[/-](\d{1,2})[/-](\d{1,2})(?:\s*\([A-Za-z]{3}\))?(?:(?:\s+|T)(\d{1,2})(?::(\d{2}))?(?::(\d{2})(?:\.\d+)?)?\s*([ap]\.?m\.?)?)?\s*(Z|[+-]\d{2}:?\d{2})?\s*$/i);
  if (!m) return undefined;
  const [, y, mo, d, h, mi, sec, ampm, zone] = m;
  let hour = h === undefined ? 0 : Number(h);
  if (ampm) hour = (hour % 12) + (/^p/i.test(ampm) ? 12 : 0);
  const parts = [Number(y), Number(mo) - 1, Number(d), hour, Number(mi ?? 0), Number(sec ?? 0)] as const;
  let t: number;
  if (zone) {
    const z = zone.toUpperCase() === "Z" ? 0 : (zone[0] === "-" ? -1 : 1) * (Number(zone.slice(1, 3)) * 60 + Number(zone.slice(-2)));
    t = Date.UTC(...parts) - z * 60_000;
  } else t = new Date(...parts).getTime();
  if (Number.isNaN(t)) return undefined;
  if (!end) return t;
  // The end of the finest unit given: the day (a local day can be 23 or 25 hours), the hour, the minute or the second.
  if (h === undefined) return zone ? t + 86_400_000 - 1 : new Date(parts[0], parts[1], parts[2] + 1).getTime() - 1;
  return t + (mi === undefined ? 3_600_000 : sec === undefined ? 60_000 : 1000) - 1;
}

/** The range a search_history call asks for, if it names one. An empty `from` or `to` asks for the start or the end, unless a query asks for a search. */
export function rangeOf(input: Record<string, unknown>): TurnRange | undefined {
  const str = (k: string) => (typeof input[k] === "string" ? (input[k] as string).trim() : undefined);
  const id = (k: string) => str(k) || undefined;
  const count = (k: string) => (typeof input[k] === "number" && Number.isFinite(input[k]) ? Math.max(0, Math.floor(input[k] as number)) : undefined);
  const range: TurnRange = { around: id("around"), before: count("before"), after: count("after"), from: id("from"), to: id("to") };
  if (range.around || range.from) return range;
  // Models fill unused fields with "", so an empty end only reads when no query asks for a search.
  if (!id("query") && (str("from") !== undefined || str("to") !== undefined)) return { ...range, from: "" };
  return undefined;
}

/** What a search_history call can return at most: one search's units. */
export const searchBudget = (profile: Pick<Profile, "searchResults" | "segmentTokens">) => profile.searchResults * profile.segmentTokens;

/**
 * search_history's range read: the turns asked for, word for word with their turn IDs, oldest first, under `budget`
 * tokens. Around a turn, the farthest go first; from one turn to another, the end is cut and the note says where to read on.
 * A turn is named as passages name it (passageKey). An Infinity budget has no limit at all, not even on turns: that is
 * the shell's search_history command writing to a pipe or a file.
 */
export function readTurns(history: Session[], range: TurnRange, budget: number, shell = true): string {
  const all = history.flatMap((s) =>
    s.turns.map((t, i) => {
      // A turn's own time when the log has it; else its label's day and time, with the label's other words dropped.
      const stamp = t.at ? Date.parse(t.at) : NaN;
      const label = (t.date ?? s.date)?.match(/^\s*\d{4}[/-]\d{1,2}[/-]\d{1,2}(?:\s*\([A-Za-z]{3}\))?(?:\s+\d{1,2}:\d{2})?/)?.[0];
      return { s, t, key: passageKey(s.id, i, t), when: Number.isNaN(stamp) ? whenOf(label) : stamp };
    }),
  );
  // A tag two turns share can't say which: the read names both by their whole IDs instead (`clash`).
  const matches = (key: string) => all.flatMap((x, i) => (x.key === key || x.t.id === key ? [i] : []));
  const clash = [range.around, range.from, range.to].map((k) => (k ? matches(k) : [])).find((m) => m.length > 1);
  if (clash) return `Turn ${all[clash[0]!]!.key} names ${clash.length} turns: ${clash.map((i) => `${all[i]!.t.id} (${all[i]!.s.date ?? "undated"})`).join(", ")}. Ask again with the whole ID.`;
  const at = (key?: string) => (key === undefined ? -1 : (matches(key)[0] ?? -1));
  // A time or an empty end in from or to becomes the turn IDs it names, then reads like a read between two IDs.
  if (!range.around) {
    const fromWhen = whenOf(range.from);
    const toWhen = whenOf(range.to, true);
    if (!range.from || !range.to || fromWhen !== undefined || toWhen !== undefined) {
      const first = !range.from ? 0 : fromWhen !== undefined ? all.findIndex((x) => x.when !== undefined && x.when >= fromWhen) : at(range.from);
      const last = !range.to ? all.length - 1 : toWhen !== undefined ? all.findLastIndex((x) => x.when !== undefined && x.when <= toWhen) : at(range.to);
      if (range.from && fromWhen === undefined && first < 0) return `No turn ${range.from} in past chats.`;
      if (range.to && toWhen === undefined && last < 0) return `No turn ${range.to} in past chats.`;
      if (first < 0 || last < first) return `No turns ${range.from ? `from ${range.from}` : "from the start"} ${range.to ? `to ${range.to}` : "to now"} in past chats.`;
      return readTurns(history, { from: all[first]!.key, to: all[last]!.key }, budget, shell);
    }
  }
  const anchor = at(range.around ?? range.from);
  if (anchor < 0) return `No turn ${range.around ?? range.from} in past chats.`;
  const MAX = budget === Infinity ? Infinity : 50;
  let lo: number;
  let hi: number;
  if (range.around) {
    lo = Math.max(0, anchor - Math.min(range.before ?? 3, MAX));
    hi = Math.min(all.length - 1, anchor + Math.min(range.after ?? 3, MAX));
  } else {
    const end = range.to ? at(range.to) : anchor + MAX;
    if (end < 0) return `No turn ${range.to} in past chats.`;
    [lo, hi] = [Math.min(anchor, end), Math.min(all.length - 1, Math.max(anchor, end), Math.min(anchor, end) + 2 * MAX)];
  }
  const render = (from: number, to: number) => {
    const out: string[] = [];
    for (let i = from; i <= to; i++) {
      const { s, t, key } = all[i]!;
      if (i === from || all[i - 1]!.s !== s) out.push(`${out.length ? "\n" : ""}### ${s.date ?? "undated"}`);
      out.push(`${t.role} [${key}]: ${t.content}`);
    }
    return out.join("\n");
  };
  let cut = false;
  while (lo < hi && estimateTokens(render(lo, hi)) > budget) {
    cut = true;
    // Around a turn, the farther end goes first; a from/to read keeps its start.
    if (range.around && anchor - lo > hi - anchor) lo++;
    else hi--;
  }
  let text = render(lo, hi);
  if (estimateTokens(text) > budget) text = text.slice(0, Math.max(0, Math.floor(budget * 3.5) - 1)) + "…";
  const more = range.around ? (cut ? "\n(Cut to fit; read on with around or from.)" : "") : hi + 1 < all.length && (cut || !range.to || hi < at(range.to)) ? `\n(More after this: read on with from "${all[hi + 1]!.key}"${shell ? ", or run search_history in bash to put it all in a file and grep it" : ""}.)` : "";
  return text + more;
}

/**
 * Turns left out of search_history this turn: a session's turns from `from` on, which the model already has word for
 * word, and `hide`, archived offers the user chose to start fresh on (loops.ts), whose turns are masked, not their whole units.
 */
export interface SearchSkip {
  sessionId?: string;
  from?: number;
  hide?: TurnRef[];
}

/** The units search_history returns, best first, with their marks. */
export function searchResults(history: Session[], query: string, profile: Profile, embed?: Embed, skip?: SearchSkip): SearchResult[] {
  const { hits } = searchUnits(maskTurns(history, skip?.hide ?? []), query, profile.segmentTokens, skip?.sessionId, skip?.from ?? 0, profile.stemmer, profile.gateKey, expandOf(profile, embed));
  return markResults(hits, profile, embed && profile.embedSim ? unitSimilarity(embed, query, profile.embedSim) : undefined);
}

/**
 * The tool's marks over searchUnits hits, split out so an eval can sweep settings over one search. Order stays the
 * search's: re-ranking the top 10 or 20 by a mix of confidence and cosine lost evidence on dev (evals/loop/search-tool.ts).
 */
export function markResults(hits: ReturnType<typeof searchUnits>["hits"], profile: Profile, sim?: (seg: Segment) => number): SearchResult[] {
  const found = hits.some((h) => h.score >= profile.minScore);
  return hits.slice(0, profile.searchResults).map(({ hit, confidence, features }) => {
    const s = sim?.(hit.item);
    const vetoed = s !== undefined && (profile.embedFloor ?? 0) > 0 && s < profile.embedFloor!;
    const gated = profile.unitGate > 0 && unitProbability(features, profile.unitWeights) < profile.unitGate;
    return { segment: hit.item, confidence, matched: hit.matched, strong: found && confidence >= profile.minConfidence && !gated && !vetoed, sim: s };
  });
}

/** Reciprocal-rank fusion, keeping the matched words from both lists. */
function fuse<T>(...lists: Hit<T>[][]): Hit<T>[] {
  const merged = new Map<T, Hit<T>>();
  for (const list of lists) {
    list.forEach((hit, rank) => {
      const prev = merged.get(hit.item);
      const score = 1 / (60 + rank);
      if (prev) {
        prev.score += score;
        prev.matched = [...new Set([...prev.matched, ...hit.matched])];
      } else merged.set(hit.item, { item: hit.item, score, matched: [...hit.matched] });
    });
  }
  return [...merged.values()].sort((a, b) => b.score - a.score);
}

const RETRIEVED = "Retrieved history, oldest first:";
export const RECENT_ANSWERS = "Your latest answers, so you stay consistent:";
const CODE = "Code the message names, from the workspace's symbol index (read the file before editing):";
export const ABOUT = "What the user has said about themselves that bears on this message, by date (their words; newer can replace older):";
export const TIMELINE = "An outline of what each stretch of your past chats with the user was about, oldest first. It is a short gist, not their words and not every detail: when the question needs specifics, search the history for them:";

/** The gists as dated lines in chat order, thinned evenly when they don't all fit in `tokens`. */
export function timelineLines(history: readonly Session[], notes: readonly Note[], tokens: number): string[] {
  const order = new Map(history.map((s, i) => [s.id, i]));
  const lines = notes
    .filter((n) => n.cue === GIST_CUE && order.has(n.from.sessionId))
    .sort((a, b) => order.get(a.from.sessionId)! - order.get(b.from.sessionId)! || a.from.turn - b.from.turn)
    .map((n) => `- [${keyOf(history, n.from)}] ${n.date ?? "?"}: ${n.value}`);
  if (tokens <= 0) return [];
  let keep = lines;
  for (let step = 2; keep.length > 1 && estimateTokens(keep.join("\n")) > tokens; step++) keep = lines.filter((_, i) => i % step === 0);
  return estimateTokens(keep.join("\n")) <= tokens ? keep : [];
}

export const NOTES = "What the user told you they prefer, chose or asked you to remember, newest value first. These are their own choices: when one bears on the request, build your answer around it, ahead of general best practice:";
// shortcut: a fixed cap; make it per profile once a reader run shows how many notes help.
const MAX_NOTE_GROUPS = 3;
const MIN_NOTE_WORDS = 2;
export const POINTERS = "Maybe related, not shown (search_history around its ID, or with the quoted words, opens one):";
// shortcut: fixed sizes picked by eye, not swept; tune once a reader run shows whether pointers get opened.
const POINTER_WORDS = 4;
const SNIPPET_WORDS = 8;

/** The unit's rarest user words (all its words when it has no user turn), so a search for them brings the unit back. */
function pointerQuery(seg: Segment, idf: (w: string) => number, stemmer: Stemmer): string {
  const own = seg.turns.filter((t) => t.role === "user");
  const raw = (own.length ? own : seg.turns).map((t) => t.content).join(" ").toLowerCase().split(/[^a-z0-9]+/);
  const byStem = new Map<string, string>();
  for (const w of raw) {
    const stem = contentWords(w, stemmer)[0];
    if (stem && !byStem.has(stem)) byStem.set(stem, w);
  }
  return [...byStem]
    .sort((a, b) => idf(b[0]) - idf(a[0]))
    .slice(0, POINTER_WORDS)
    .map(([, w]) => w)
    .join(" ");
}

function renderPointer(seg: Segment, query: string): string {
  const i = Math.max(0, seg.turns.findIndex((t) => t.role === "user"));
  const first = seg.turns[i]?.content.split(/\s+/).filter(Boolean) ?? [];
  const snippet = first.slice(0, SNIPPET_WORDS).join(" ") + (first.length > SNIPPET_WORDS ? "…" : "");
  return `- [${passageKey(seg.sessionId, seg.start + i, seg.turns[i])}] ${seg.date ?? "undated"}: "${snippet}" · "${query}"`;
}

// Claims that go stale: prices, plans, versions, what's free or still around (the GitHub Models lesson).
const VOLATILE = /(?:\bfree\b|\bprices?\b|\bpricing\b|\$\d|\bper month\b|\bsubscription\b|\bfree tier\b|\blatest\b|\bnewest\b|\bversion\b|\bv\d+\.\d|\bdeprecated\b|\bretired\b|\bdiscontinued\b|\bstill available\b|\brate limits?\b)/i;

function renderSegment(seg: Segment, registers: Pick<Registers, "rejected" | "updates">, confidence: number, matched: string[], history: Session[]): string {
  const session = history.find((s) => s.id === seg.sessionId);
  // No chat ids here: the date is the source the model can use, and ids can carry labels it shouldn't see.
  const stale = seg.turns.some((t) => t.role === "assistant" && VOLATILE.test(t.content));
  const lines = [
    `### ${seg.date ?? "undated"} · confidence ${round(confidence)} · matched ${matched.slice(0, 3).join(", ")}${seg.partial ? " · part of a longer turn" : ""}${stale ? " · prices, versions or availability you gave then may have changed: check before repeating" : ""}`,
  ];
  seg.turns.forEach((turn, i) => {
    const key = refKey({ sessionId: seg.sessionId, turn: seg.start + i });
    const update = registers.updates.get(key);
    const later = update ? ` [changed later (${label(history, update.from)}): "${update.text}"]` : "";
    lines.push(`${turn.role} [${passageKey(seg.sessionId, seg.start + i, session?.turns[seg.start + i])}]: ${registers.rejected.has(key) ? "[an answer the user rejected, left out]" : turn.content}${later}`);
  });
  return lines.join("\n");
}

// A message that asks about the past. Only those get a not-found line; "write me a regex" doesn't need one.
const ASKS_PAST =
  /\b(?:remember|recall|did (?:i|we|you)|have i|i (?:told|asked|said|mentioned)|you (?:said|told|mentioned|suggested|recommended|gave)|we (?:talked|discussed|said|decided)|last (?:time|week|month|year)|again|earlier|before|previously|what (?:was|were|did i)|recuerdas|te dije|dijiste|la última vez|otra vez)\b/i;

/** P19: say the search came back empty, so the model says "I don't see that" instead of guessing. */
function notFoundLine(message: string): string[] {
  if (!ASKS_PAST.test(message)) return [];
  const words = message.toLowerCase().split(/[^a-z0-9]+/).filter((w) => contentWords(w).length).slice(0, 6);
  return words.length ? ["", `Searched past chats for "${words.join(" ")}": nothing relevant found.`] : [];
}

/**
 * The topic window: the raw window widens back over earlier turns of the session while they stay on the same topic
 * (share a word with the stretch so far), up to `maxTokens`. A turn with no content words ("ok") doesn't end it, since a
 * false shift that drops context mid-thought costs more than carrying a little extra.
 */
function topicStart(turns: Turn[], start: number, maxTokens: number, stemmer: Stemmer): number {
  if (maxTokens <= 0) return start;
  const words = new Set(turns.slice(start).flatMap((t) => contentWords(t.content, stemmer)));
  let spent = 0;
  while (start > 0) {
    const turn = turns[start - 1]!;
    const own = contentWords(turn.content, stemmer);
    if (own.length && !own.some((w) => words.has(w))) break;
    spent += estimateTokens(turn.content);
    if (spent > maxTokens) break;
    for (const w of own) words.add(w);
    start--;
  }
  return start;
}

/** The session the message continues: the one named, else the newest one at `now` (log.ts's currentSession). */
export function currentOf(history: Session[], id?: string, now?: Date): Current | undefined {
  if (id === undefined) return now && currentSession(history, now);
  const session = history.find((s) => s.id === id);
  return session && { session, idle: 0 };
}

/** Turns that ride along raw after a break of 30 minutes or more: the last one, as on every profile; never more than the profile's rawTurns. */
// shortcut: fixed, not per profile; make it a profile setting if the evals ever get timed chats to sweep it on.
export const AFTER_BREAK_TURNS = 1;
/** Said when the turns riding along raw are from before a break, so the model knows they're old. */
const ANSWERED_WORDS = 80;
export const ANSWERED = (key: string, text: string) => {
  const words = text.trim().split(/\s+/);
  return `Your last reply, after this packet, answered this message from the user [${key}]: "${words.length > ANSWERED_WORDS ? `${words.slice(0, ANSWERED_WORDS).join(" ")}…` : text.trim()}"`;
};

export const AFTER_BREAK = (ms: number) => {
  const minutes = Math.round(ms / 60_000);
  const hours = Math.round(minutes / 60);
  const days = Math.round(hours / 24);
  const ago = minutes < 90 ? `${minutes} minutes` : hours < 48 ? `${hours} hours` : `${days} days`;
  return `The last messages before this one were ${ago} ago.`;
};

export function label(history: Session[], ref: TurnRef): string {
  const date = history.find((s) => s.id === ref.sessionId)?.date;
  return date ? `said ${date}` : `chat ${ref.sessionId}`;
}

/** Sort key: date first (dates like "2023/05/20 (Sat) 10:19" sort as text), then place in the history. */
function order(history: Session[], seg: Segment): string {
  const at = history.findIndex((s) => s.id === seg.sessionId);
  return `${seg.date ?? ""}|${String(at).padStart(6, "0")}|${String(seg.start).padStart(6, "0")}`;
}

function earliestDate(history: Session[]): string {
  return history.map((s) => s.date).filter((d): d is string => !!d).sort()[0] ?? "";
}

const round = (n: number) => Math.round(n * 100) / 100;
