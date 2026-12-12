// Per-model settings. Defaults are starting points; the evals sweep them per model.

import type { ExpandOptions } from "./about.ts";
import type { KeyDenoise } from "./segments.ts";
import type { Stemmer } from "./text.ts";

export type PointerPick = "rank" | "gate" | "cosine" | "mix";

export interface Profile {
  name: string;
  /** The model's whole context window in tokens: prompt, packet, recent turns, tool results and answer. */
  contextWindow: number;
  /** History size in tokens before packets replace the plain chat. Below it the model gets the whole chat. */
  switchAt: number;
  /** Ceiling on the packet, rules and registers included. A ceiling, not a target: see minConfidence. */
  packetTokens: number;
  /**
   * Retrieved units scoring below this share of the best match stay out, even with budget left,
   * so the packet is the smallest one that still has what's needed. 0 always fills to the ceiling.
   */
  minConfidence: number;
  /**
   * Absolute bar: when no unit's BM25 score reaches this share of the most any unit could score on the query, the
   * packet retrieves nothing. minConfidence is relative, so without this the best weak match always gets in. 0 turns it off.
   */
  minScore: number;
  /** Unit gate (gate.ts): units whose probability of holding evidence is under this stay out. 0 turns it off. */
  unitGate: number;
  /** Gate weights; the shipped UNIT_WEIGHTS when absent. Evals pass cross-validated folds here. */
  unitWeights?: readonly number[];
  /**
   * Pointer tier (P15): units the unit gate lets in with a probability under this come in as a one-line pointer (date,
   * opening words, a search_history query that brings the unit back) instead of whole. Needs a search tool. 0 turns it off.
   */
  pointerGate: number;
  /** Most pointers in one packet; medium units past it stay out. */
  maxPointers: number;
  /** Which medium units fill the pointer cap (packet.ts pickPointers): search rank (default), gate probability, cosine, or both. */
  pointerPick?: PointerPick;
  /** A medium unit whose best-turn cosine (needs `embed` and embedSim) reaches this comes in whole, not as a pointer. Absent: off. */
  pointerPromote?: number;
  /** A medium unit whose best-turn cosine is under this drops instead of becoming a pointer. Absent: off. */
  pointerFloor?: number;
  /** How search stems words (see text.ts). minScore depends on it: a stemmer that matches more words lifts every score. */
  stemmer: Stemmer;
  /** P26: denoise mode (segments.ts) for the text the absolute score and the gate judge; ranking keeps the full text. */
  gateKey?: KeyDenoise;
  /** Recent turns of the current session that ride along raw, outside the packet. */
  rawTurns: number;
  /** Topic window: the raw window widens back over earlier same-topic turns of the session, up to this many tokens. 0 or absent: off. */
  topicTokens?: number;
  /** P19: when a lookup ran and nothing came in, say so in one line ("Searched past chats for …: nothing relevant found"). */
  notFound?: boolean;
  /** A unit that ends on a question brings the unit with its answer, if it fits. Off in the eval profiles: on LongMemEval it
   * costs ~10% more tokens for no recall at the default budget, since nearly all its evidence is user turns. */
  answerFollows?: boolean;
  /** Hard cap on one retrieved unit. A longer turn is split at paragraph breaks. */
  segmentTokens: number;
  /** Most pieces a counting question brings in (tally mode, see tally.ts). 0 turns tally mode off. */
  tallyPieces: number;
  /**
   * Tally gate: a piece comes in only when some segment holding its turn reaches this unit-gate probability (gate.ts),
   * so counting questions face the same bar as whole segments. 0 turns it off.
   */
  tallyGate: number;
  /** Evals only: judge pieces by a logistic over all of TALLY_FEATURES with these weights instead (fit-tally-gate.ts). */
  tallyWeights?: readonly number[];
  /**
   * Interest notes (notes.ts) come in when they cover at least this share of the message's IDF weight, and only
   * when the absolute bar already let history in. 0 turns notes off.
   */
  noteCoverage: number;
  /** The model2vec model the embedding gate was tuned with; the caller loads it and passes `embed` to buildPacket. */
  embedModel?: string;
  /** Which cosine the embedding gate uses when the caller passes an embedder: the whole unit's, or its best turn's. Absent: off. */
  embedSim?: "segment" | "maxsim";
  /** Embedding veto: a unit the gate kept stays out when its cosine to the message is under this. 0 or absent: off. */
  embedFloor?: number;
  /** Up to `k` user turns the packet adds by cosine to the message, each at `floor` or above, on top of the BM25 units (needs `embed`). Absent: off. */
  embedRecall?: { k: number; floor: number };
  /**
   * Up to `k` note groups (notes.ts) the packet adds by cosine to the message, each at `floor` or above, on top of the
   * ones that share its words, behind the same bar (needs `embed`). Absent: off.
   */
  noteRecall?: { k: number; floor: number };
  /** About-you lines (about.ts): user sentences the intent classifier reads as facts, preferences, events, ongoing things or corrections, matched to the message (needs `embed`). Absent: off. */
  about?: { tokens: number; minP: number; minCover?: number; expand?: { floor: number; k: number } };
  /**
   * Evals only for now: chat search also scores the history's words that Potion puts closest to each of the message's
   * words, each at its cosine as weight ("family" also matches "sister"), as about.ts does for about-you lines. Needs `embed`. Absent: off.
   */
  queryExpand?: ExpandOptions;
  /**
   * Evals only for now. prf: pseudo-relevance feedback, the rarest words of the top `docs` units from the plain search
   * added at `weight` (`terms` of them). embedList: a third ranking for the fusion, units by their best user turn's
   * cosine to the message (top `k`), next to the two BM25 rankings. Both need nothing but the history (embedList, `embed`).
   */
  /** Evals only for now: a unit must reach this share of the best candidate's unit-gate probability (0 or absent: off). */
  relGate?: number;
  /** Evals only for now: a unit must reach this share of the best candidate's cosine to the message (needs `embed`; 0 or absent: off). */
  relSim?: number;
  /** Evals only for now: cut the candidates at the first gate-probability drop to under this share of the one before (0 or absent: off). */
  gapCut?: number;
  searchExtras?: { prf?: { docs: number; terms: number; weight: number }; embedList?: { k: number } };
  /** Tokens for the timeline of the look-back's gists (one line per stretch of past chat), behind the same gate as the rest. Absent: off. */
  timeline?: number;
  /** How many of the model's own latest answers in this chat go in the registers. */
  recentAnswers: number;
  /** Whether a per-turn gate can skip retrieval for messages that need none, like "thanks". */
  gate: boolean;
  /** The fixed "this is a best guess" line. Tested on and off per model. */
  trustNote: boolean;
  /**
   * The history notice also says to call recall with everything missing before answering (RECALL_HINT). Off unless set:
   * a nudge toward tools can multiply searches and tokens (the trust note did), so it waits for a dev-slice run.
   */
  recallHint?: boolean;
  /** The standing-rules register in the packet's head. On unless set false; the eval's packet-norules arm turns it off. */
  standingRules?: boolean;
  /** Searches the model may run per turn. 0 gives it no search tool. */
  maxToolRounds: number;
  /**
   * How the packet's search reaches the model. "block" (default): retrieved units sit in the <packet> block. "tools": the
   * same search runs as a real search_history call placed after the message, as if the model had made it, and its result
   * is exactly what that tool returns for that query this turn, so the model can judge the query and search again.
   * Needs maxToolRounds > 0. Both shipped profiles use "tools", the way the web chat runs; "block" is the eval ablation.
   */
  packetAs?: "block" | "tools";
  /** Units one search returns. */
  searchResults: number;
  /** Ceiling on one search_files result, definitions and matches together. */
  fileSearchTokens: number;
  /** Most ranked places one search_files call returns, past its exact definitions. */
  fileResults: number;
  /**
   * The model manages its own small window (Squiggle's AI-managed mode, core's turn.ts): told up front that its window
   * is small, a budget line each round and a low-room note in tool results, the checkpoint tool, plan and done, and big
   * tool outputs saved to a file. Every profile chains to a fresh context when a round won't fit; this adds the rest.
   */
  managed?: boolean;
  /** With `managed`: one tool output bigger than this share of the window is saved whole and the model gets its start and end. */
  outputShare?: number;
  /** Room kept for the model's answer, thinking included. */
  answerTokens: number;
  /** The compaction baseline folds history into a summary once the transcript passes this. */
  compactAt: number;
  /**
   * The reply names each message's topics as `area / thread` on a hidden last line, and the packet lists the names in
   * use (topics.ts). Off when absent.
   */
  topics?: boolean;
  /**
   * With topics on: each name on that line carries a one-line status of where its thread stands, and after a long gap
   * the packet gets a welcome back naming the open threads (topics.ts). Off when absent.
   */
  statuses?: boolean;
}

export const PROFILES = {
  claude: {
    name: "claude",
    // shortcut: 200K is the common Claude window; set per model once the reader ladder runs other Claude models.
    contextWindow: 200_000,
    // Packets only save money once history passes roughly 80-100K tokens, given prompt caching.
    switchAt: 80_000,
    packetTokens: 8000,
    minConfidence: 0.3,
    // Highest bar with no all-evidence loss on the dev slice; 0.18 drops a question (P02 sweep).
    minScore: 0.17,
    // Highest unit-gate threshold with no all-evidence loss in leave-one-type-out CV; 0.004 loses one question for half the FI (P03 sweep).
    unitGate: 0.002,
    // P15 sweep on dev: units under 0.004 shrink to pointers, at most 3 (one per search round); whole all-evidence loses
    // a question, but every question stays readable through its pointers, with 12% fewer tokens. The FI cut on every tier
    // comes from the cap dropping medium units; with no cap FI matches the unit gate alone.
    pointerGate: 0.004,
    // Pointer pick (evals/loop/pointer-sweep.ts dev sweep, with the embedding veto): on should-be-empty prompts every
    // pointer is a false inclusion, so which medium units fill the cap (rank, gate probability, cosine, both) moves no FI;
    // only how many pointers do. A medium unit whose best-turn cosine is under 0.3 drops instead of taking a line, and the
    // cap falls to 2: every recall row holds, pointer FI per tier falls by half or more. The one question found through a
    // pointer sits between 0.35 and 0.4 (0.4 loses it), so the floor sits two steps back from that edge, fit in-sample on
    // dev. Promoting a high-cosine medium unit to whole (0.4) only added FI.
    maxPointers: 2,
    pointerFloor: 0.3,
    // Porter matched more wrong units at every bar that kept recall (P17 sweep), so claude keeps the suffix stripper.
    stemmer: "suffix",
    // P26 on the gate only: the bar and the gate judge units with stock assistant sentences dropped, at the full text's
    // length; ranking keeps the full text. Same recall, fewer tokens, fewer false inclusions on every tier. Without
    // "fulllen" the shorter keys scored higher and tier 2 gained a unit. The bar stays (0.18 loses a question, 0.16 adds FI).
    gateKey: "boilerplate+fulllen+matched",
    // Embedding veto (evals/loop/embed-gate.ts dev sweep): a gate-kept unit whose best turn's cosine to the message is
    // under 0.2 stays out. Every recall row holds, 10% fewer tokens, 15-35% fewer false inclusions per tier. 0.25 still
    // holds and cuts more, but 0.3 loses two questions, so the floor sits two steps back from that edge (the floor is
    // fit in-sample on dev). potion-base-8M beat potion-retrieval-32M here (32M lost a preference question above 0.09).
    // Only applies when the caller passes `embed`; without one, packets are unchanged.
    embedModel: "potion-base-8M",
    embedSim: "maxsim",
    embedFloor: 0.2,
    // evals/loop/embed-recall.ts: the 5 user turns closest by cosine, whole-turn (sentence-level did worse on dev). The
    // 0.4 floor kept every evidence turn it added on dev and cut the other turns it added by more than half.
    embedRecall: { k: 5, floor: 0.4 },
    // BEAM-100K's 39 preference questions: the note a question needs ranked in the top 5 by cosine among every other
    // conversation's preferences 32 times; no single cosine bar separated them (median 0.44 vs 0.36 at the others' 90th
    // percentile), so it's the top k over a low floor.
    noteRecall: { k: 20, floor: 0.2 },
    timeline: 1600,
    // evals/loop/about.ts on dev: about-you lines reached 38 of 47 questions' evidence (37 without), temporal 11 of 13
    // (10 without), for about 260 tokens.
    about: { tokens: 600, minP: 0.5, minCover: 0.08, expand: { floor: 0.6, k: 5 } },
    rawTurns: 1,
    // Small units beat whole exchanges at every budget on the dev slice (evals/results). 400 keeps a short
    // question and answer together; smaller still scored a little higher on a benchmark whose facts sit in user turns.
    segmentTokens: 400,
    tallyPieces: Infinity,
    // The unit gate's own threshold, so no new tuned number (fit-tally-gate.ts sweep: any higher bar loses a multi-session question).
    tallyGate: 0.002,
    noteCoverage: 0.5,
    recentAnswers: 2,
    gate: true,
    // Off, as in the web chat: one setup for every entry point.
    trustNote: false,
    maxToolRounds: 3,
    // Back to the block (Dec 1, 2026): as tool calls, the prefetched search carried only the search tool's top results,
    // and accuracy dropped on both readers (Haiku 80% to 70%, LFM3 1.7B 50% to 33% on the dev slice).
    packetAs: "block",
    searchResults: 3,
    // search_files: a handful of places with three snippet lines each, about what three history units cost. Not tuned.
    fileSearchTokens: 1500,
    fileResults: 6,
    // Off: a 200K window rarely fills in one turn, and Claude works through several steps in one context fine. Plan
    // steps would cost a round trip each and drop the working context. Chaining still catches a turn that fills it.
    managed: false,
    answerTokens: 4000,
    compactAt: 30_000,
    topics: true,
    statuses: true,
  },
  // LFM3 1.7B in the browser, with about 6K tokens of context to spend.
  smallLocal: {
    name: "small-local",
    contextWindow: 6000,
    // Small models fall apart on long context, so packets take over almost at once.
    switchAt: 2500,
    packetTokens: 2500,
    minConfidence: 0.3,
    // CV sweep: one question for about half the false inclusions; 0.013 loses three. Keeps minScore, which the gate doesn't replace.
    unitGate: 0.01,
    // Pointer-pick sweep with the embedding veto: at caps 1-2 every gate and pick loses at least two questions whole and
    // readable (0.02: 59.6/61.7%; 0.05: 46.8/57.4%), though picking by gate or cosine beats rank by one readable question.
    // Off. Recorded option (P15 dev sweep): 0.05 with no cap halves packet tokens (1,425 -> 752) at the same false
    // inclusions, but whole all-evidence falls 66.0 -> 46.8% (63.8% readable in one search), a bet that a 1.7B model runs
    // the pointer search. Not taken until a reader run shows it does. Any cap cost more readable recall than it saved.
    pointerGate: 0,
    maxPointers: Infinity,
    // P17 sweep, with the tally and unit gates on: Porter stemming finds two more dev questions at bars 0.20 to 0.24 and
    // the bar cuts false inclusions; only 0.25 adds none on any tier (+1 question, 6% fewer tokens). 0.25 is the cliff
    // (0.26 untested, 0.24 keeps a second question but adds tier-3 FI), and 7 of 47 answerable packets come back empty.
    // Two-word queries where one word never matches ("concerts ... this year") come back empty at this bar.
    minScore: 0.25,
    stemmer: "porter",
    // No gateKey: at 0.25 it added tokens and tier-3 false inclusions, and 0.26 loses a question (P26 gate-key sweep).
    // Embedding veto, as on claude with the same potion-base-8M (one 30 MB model for both, against 125 MB for
    // potion-retrieval-32M): 0.25 holds every recall row with 5% fewer tokens and 17-38% fewer false inclusions per tier;
    // 0.3 still holds whole recall but loses a turn, 0.4 loses two questions. Recorded option: 32M at 0.18 cuts more
    // (FI 0.87/0.09) but sits nearer its edge (0.22 loses two questions) and is four times the download.
    embedModel: "potion-base-8M",
    embedSim: "maxsim",
    embedFloor: 0.25,
    embedRecall: { k: 5, floor: 0.4 },
    // About-you lines are off here: on dev they cost a whole unit's worth of the 2,500 budget and reached nothing new
    // (evals/loop/about.ts, small-local: all-evidence 31 → 30 of 47, evidence reached 31 → 31).
    rawTurns: 1,
    segmentTokens: 400,
    // Ungated, every cap that kept its recall gain added wrong pieces (P06). Behind the tally gate it holds recall with
    // fewer tokens and fewer false inclusions (fit-tally-gate.ts sweep).
    tallyPieces: Infinity,
    tallyGate: 0.01,
    noteCoverage: 0.5,
    recentAnswers: 1,
    gate: true,
    trustNote: true,
    maxToolRounds: 1,
    // Back to the block (Dec 1, 2026): as tool calls, the prefetched search carried only the search tool's top results,
    // and accuracy dropped on both readers (Haiku 80% to 70%, LFM3 1.7B 50% to 33% on the dev slice).
    packetAs: "block",
    searchResults: 1,
    // One good search beats several greps in a 6K window: a few places, kept short. Not tuned.
    fileSearchTokens: 500,
    fileResults: 3,
    managed: true,
    // A quarter of 6K: one `git show` of a big file can't take the window, and four results still fit beside the packet.
    outputShare: 0.25,
    answerTokens: 600,
    compactAt: 2500,
    // Topics and statuses off: a 1.7B model writing the hidden line is untested, and the list would spend its small budget.
  },
} satisfies Record<string, Profile>;

export const profileByName = (name: string): Profile | undefined => Object.values(PROFILES).find((p) => p.name === name);
