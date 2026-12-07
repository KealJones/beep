// Nested topics. The reply model names what each user message was about as one to three `area / thread` names on a
// hidden last line (TOPICS_NOTE). splitTopics takes that line off before the reply is shown, saved, synced or read
// aloud, and the names go on the user turn. topicTree reads them back: names the static embedder (embed.ts) reads as
// the same at SAME_TOPIC or above are one area, or one thread inside an area. Each thread goes active, then quiet, then
// archived as time passes since it was last mentioned; marked done, it archives at once; mentioned again, it's active.
// No model call and nothing deleted. Turns from before replies named topics stay untagged: Potion filing them under
// named topics was right only about 40% of the time on real chats (evals/results/topic-sort.md).
// With profile.statuses the same line gives each thread a one-line status after a colon; the newest wins, and each
// thread keeps every status with the turn it came from. welcomeBack picks what a note after a long gap names.

import type { Session, TurnRef } from "./chat.ts";
import { cosine, type Embed } from "./embed.ts";

/** Added to the system prompt (topicSystem); the packet's topic list (topicList) gives the names to reuse. */
export const TOPICS_NOTE =
  "End every reply with one last line the user never sees: <topics>area / thread; area / thread</topics>. " +
  "Name what the user's message was about as one to three topics, each written `area / thread`: the area is the broad project or part of life it belongs to (one or two lowercase words, like a project name), and the thread is the specific piece of work or subject inside that area (two to five lowercase words). A thread is work that lasts days, like a PR or a feature, not one question. " +
  "Reuse an area and thread from the topic list whenever one fits; reuse the area and make a new thread when it's a new piece of the same project; only make a new area for something genuinely new. " +
  "Write [done] after a thread when this message finishes it, like a merged PR or something shipped: `area / thread [done]`.";

/** Added after TOPICS_NOTE on profiles with status lines. */
export const STATUS_NOTE =
  "After each thread, add a colon and a short status saying exactly where that thread stands now, after this reply: what's done, what's next, or what it's waiting on, in under 15 words and with no semicolons, like `beep / nested topics: PR #28 open, merge threshold under test`. The topic list shows each thread's last status: update it, don't start over.";

/** The system prompt a profile sends: with the topics note when the profile names topics, and the status note with it. */
export const topicSystem = (system: string, profile: { topics?: boolean; statuses?: boolean }) =>
  profile.topics ? `${system}\n\n${TOPICS_NOTE}${profile.statuses ? ` ${STATUS_NOTE}` : ""}` : system;

/** Two area names, or two thread names in one area, are one at or above this cosine. */
export const SAME_TOPIC = 0.85;

export interface TopicName {
  area: string;
  thread: string;
  /** Written `[done]`: this message finished the thread. */
  done: boolean;
  /** Where the thread stands now, written after a colon: "beep / nested topics: PR #28 open". */
  status?: string;
}

/** A status is one line; longer ones are cut here. */
const STATUS_CHARS = 160;
const DONE = /\s*\[done\]\s*/gi;

/**
 * Reads one name as written, like "beep / nested topics [done]: merged". A name with no slash is an area's "general"
 * thread. Everything after the first colon is the status, kept in its own case.
 */
export function parseTopic(text: unknown): TopicName | undefined {
  // Saved or imported data can hold anything; one bad entry mustn't throw inside every send.
  if (typeof text !== "string") return undefined;
  const colon = text.indexOf(":");
  const head = colon < 0 ? text : text.slice(0, colon);
  let t = head.toLowerCase().replace(/[`*"“”]/g, "").replace(/\s+/g, " ").trim();
  const said = colon < 0 ? "" : text.slice(colon + 1).replace(/\s+/g, " ").trim();
  const done = /\[done\]/i.test(t) || /\[done\]/i.test(said);
  t = t.replace(DONE, " ").trim();
  const [area = "", ...rest] = t.split("/").map((p) => p.trim());
  const thread = rest.filter(Boolean).join(" ") || "general";
  // "area" is the note's own placeholder, which small models copy as a name ("area / thread").
  if (!area || area === "area" || area.length > 40 || thread.length > 80) return undefined;
  const line = said.replace(DONE, " ").trim();
  const status = line.length > STATUS_CHARS ? `${line.slice(0, STATUS_CHARS - 1).trimEnd()}…` : line;
  return status ? { area, thread, done, status } : { area, thread, done };
}

export const formatTopic = (t: TopicName) => `${t.area} / ${t.thread}${t.done ? " [done]" : ""}${t.status ? `: ${t.status}` : ""}`;

// The line's tail: names (a "<" only when another character other than "/" follows it, so "p95 < 50ms" in a status
// stays in), then a closing tag that may be cut off anywhere, then stray backticks or punctuation. A cut opening tag
// ("<topi" at max_tokens) is a reply that ends in a prefix of "<topics".
const TAIL = /^<topics>?((?:[^<]|<(?=[^/]))*)(<(?:\/(?:t(?:o(?:p(?:i(?:c(?:s>?)?)?)?)?)?)?)?)?[\s`.,;:!?]*$/;
const CUT_OPENING = /<t(?:o(?:p(?:i(?:cs?)?)?)?)?$/;
/** One to three `area / thread` names, lowercase before any status, alone on the reply's last line after a blank line. */
const NAME = String.raw`[^\sA-Z:;/][^A-Z:;/\n]* \/ [^A-Z:;/\n]+?(?: \[done\])?`;
const TOPIC_NAME = String.raw`${NAME}(?::[^;\n]*)?`;
// The last name's status may hold a ";" ("logo broken; proposed inlining it"), which would read as another name.
const BARE_TOPICS = new RegExp(String.raw`\n[ \t]*\n((?:${TOPIC_NAME}; ?){0,2}${NAME})(:[^\n]*)?$`);

/**
 * Takes the <topics> line off the end of a reply: the reply to show and save, plus up to three names as stored. It goes
 * from the last "<topics" on, when all that follows is names and a closing tag, even cut off, wrapped in backticks or
 * followed by punctuation. Names count only once the closing tag has started; a line cut before that goes with none.
 */
export function splitTopics(reply: string): { reply: string; topics?: string[] } {
  // Small models sometimes write the line without its tags; a last line, after a blank one, that is nothing but
  // lowercase `area / thread` names (each maybe with a ": status") is that line.
  // Text after a whole line: an echo of the packet's topic list ("kiln-and-co / … — wait") goes; anything else stays, above it.
  // Only a tag on its own line, with whole lines after it; a mention mid-sentence or a stray backtick is handled below.
  const closed = [...reply.matchAll(/(?:^|\n)[ \t]*<topics>[^<\n]*<\/topics>[ \t]*(?=\n)/g)].at(-1);
  const after = closed ? reply.slice(closed.index! + closed[0].length).trim() : "";
  if (closed && /[a-z]/i.test(after)) {
    const r = splitTopics(reply.slice(0, closed.index! + closed[0].length));
    return !after.includes("\n") && /^[^\sA-Z:;/][^A-Z\n]* \/ /.test(after) ? r : { ...r, reply: `${r.reply}\n\n${after}` };
  }
  const bare = reply.trimEnd().match(BARE_TOPICS);
  if (!reply.includes("<topics") && bare) return splitTopics(`${reply.slice(0, bare.index)}\n<topics>${bare[1]}${(bare[2] ?? "").replace(/;/g, ",")}</topics>`);
  const at = reply.lastIndexOf("<topics");
  const m = at >= 0 ? reply.slice(at).match(TAIL) : null;
  if (!m) {
    const cut = reply.trimEnd().match(CUT_OPENING);
    return cut ? { reply: unwrap(reply.trimEnd().slice(0, cut.index)) } : { reply };
  }
  const rest = unwrap(reply.slice(0, at));
  // A piece with no "/" before its first colon, right after a piece with a status, is that status's own semicolon.
  const parts: string[] = [];
  for (const part of m[2] ? m[1]!.split(/[;\n]/) : []) {
    const head = part.includes(":") ? part.slice(0, part.indexOf(":")) : part;
    const prev = parts.at(-1);
    const status = prev?.includes(":") && prev.slice(prev.indexOf(":") + 1).trim();
    if (prev !== undefined && status && !head.includes("/") && part.trim()) parts[parts.length - 1] = `${prev};${part}`;
    else parts.push(part);
  }
  const seen = new Set<string>();
  const topics: string[] = [];
  for (const part of parts) {
    const t = parseTopic(part);
    const key = t && `${t.area} / ${t.thread}`;
    if (!t || seen.has(key!) || topics.length >= 3) continue;
    seen.add(key!);
    topics.push(formatTopic(t));
  }
  return topics.length ? { reply: rest, topics } : { reply: rest };
}

/** What's left before the line, without the one backtick that opened a wrapped line. */
const unwrap = (before: string) => before.replace(/`$/, "").trimEnd();

export type TopicState = "active" | "quiet" | "archived";

/** How long a thread goes unmentioned before it's quiet, then archived. Settings in the web app. */
export interface TopicSettings {
  quietDays: number;
  archiveDays: number;
}
export const TOPIC_SETTINGS: TopicSettings = { quietDays: 7, archiveDays: 30 };

/** A user's "done" or "reopen" on a thread, from the sidebar. A later mention of the thread overrides it. */
export interface TopicMark {
  /** The thread as `area / thread`. */
  topic: string;
  done: boolean;
  /** When, in ms. */
  at: number;
  /** The chat's last turn when it was marked, by ID: a mention in a turn written after it counts as after the mark. Without one, times decide. */
  turn?: string;
}

/** One status line, with the user turn whose reply wrote it. */
export interface TopicStatus {
  text: string;
  ref: TurnRef;
  /** The session's time, in ms. */
  at: number;
}

export interface TopicThread {
  /** Stable while history only grows: `area id / first name used`. */
  id: string;
  /** The area's id. */
  area: string;
  /** The name used most. */
  name: string;
  /** Every name merged into it. */
  names: string[];
  state: TopicState;
  /** Marked done by the model or the user, and not mentioned since. Always archived. */
  done: boolean;
  /** User turns that named it, oldest first by time (list order breaks ties). */
  turns: TurnRef[];
  /** When it was last mentioned or reopened, in ms. */
  lastAt: number;
  /** The newest status line, when any reply gave one. */
  status?: string;
  /** Every status line, oldest first: the thread's timeline. */
  statuses: TopicStatus[];
}

export interface TopicArea {
  /** Stable while history only grows: the first name used. */
  id: string;
  name: string;
  names: string[];
  /** The liveliest of its threads': an area fades when all its threads have. */
  state: TopicState;
  /** Most recently active first. */
  threads: TopicThread[];
  lastAt: number;
}

export interface TopicTree {
  /** Most recently active first, archived included. */
  areas: TopicArea[];
  /** The threads each tagged user turn named, keyed `${sessionId}#${turn}`. */
  byTurn: Map<string, TopicThread[]>;
}

export interface TopicOptions {
  /** Merges look-alike names; without it only exact names merge. */
  embed?: Embed;
  marks?: TopicMark[];
  /** The time states are judged at, in ms. Default: the newest session's date. */
  now?: number;
  settings?: Partial<TopicSettings>;
  /** The merge cosine; SAME_TOPIC by default. */
  same?: number;
}

const DAY = 86_400_000;

/** A session's date in ms (local time), from `date` or the id: "2026/11/30 (Mon)", optionally with "HH:MM". */
export function sessionTime(s: Pick<Session, "id" | "date">): number | undefined {
  const m = (s.date ?? s.id).match(/^(\d{4})[/-](\d{2})[/-](\d{2})(?:\D+?(\d{1,2}):(\d{2}))?/);
  return m ? new Date(+m[1]!, +m[2]! - 1, +m[3]!, +(m[4] ?? 0), +(m[5] ?? 0)).getTime() : undefined;
}

interface Group<T> {
  id: string;
  counts: Map<string, [count: number, last: number]>;
  vecs: Float32Array[];
  items: T;
}

/**
 * The group a name belongs to: the same name, else the closest name at or above `same`. With `make`, a mention: the
 * name joins that group, or a new one when none fits. Without it, a lookup that changes nothing.
 */
function groupOf<T>(groups: Group<T>[], name: string, embed: Embed | undefined, same: number, make?: () => T): Group<T> | undefined {
  const exact = groups.find((g) => g.counts.has(name));
  if (exact) return exact;
  const v = embed?.(name);
  let best: Group<T> | undefined;
  let score = same;
  if (v) for (const g of groups) for (const w of g.vecs) if (cosine(v, w) >= score) (best = g), (score = cosine(v, w));
  if (!make) return best;
  best ??= groups[groups.push({ id: name, counts: new Map(), vecs: [], items: make() }) - 1]!;
  best.counts.set(name, [0, 0]);
  if (v) best.vecs.push(v);
  return best;
}

const topName = (counts: Map<string, [number, number]>) => [...counts].sort((a, b) => b[1][0] - a[1][0] || b[1][1] - a[1][1])[0]![0];

interface Mention {
  ref: TurnRef;
  /** The turn's ID, when it has one: IDs sort in the order turns were written. */
  id?: string;
  seq: number;
  at: number;
  done: boolean;
  status?: string;
}

/** Areas and threads from the names on user turns, merged, with each one's state. Deterministic: no model call. */
export function topicTree(history: Session[], options: TopicOptions = {}): TopicTree {
  const { embed, marks = [], same = SAME_TOPIC } = options;
  const settings = { ...TOPIC_SETTINGS, ...options.settings };
  const times = history.map((s) => sessionTime(s));
  const now = options.now ?? Math.max(0, ...times.filter((t) => t !== undefined));
  const areas: Group<Group<Mention[]>[]>[] = [];
  const byKey = new Map<string, Group<Mention[]>[]>();
  let seq = 0;
  history.forEach((s, si) =>
    s.turns.forEach((turn, i) => {
      if (turn.role !== "user" || !Array.isArray(turn.topics) || !turn.topics.length) return;
      seq++;
      const named: Group<Mention[]>[] = [];
      for (const raw of turn.topics) {
        const t = parseTopic(raw);
        if (!t) continue;
        const area = groupOf(areas, t.area, embed, same, () => [])!;
        const thread = groupOf(area.items, t.thread, embed, same, () => [])!;
        for (const [g, name] of [[area, t.area], [thread, t.thread]] as const) g.counts.set(name, [g.counts.get(name)![0] + 1, seq]);
        if (named.includes(thread)) {
          // Two names for one thread in one line: the first status given counts.
          thread.items.at(-1)!.status ??= t.status;
          continue;
        }
        // A side-thread turn carries its own day; a main-chat turn's is its session's, or its own time when it has a
        // later one (a turn-log turn; a migrated turn's stand-in time is earlier than its day, so its day counts).
        const day = (typeof turn.date === "string" ? sessionTime({ id: turn.date }) : undefined) ?? times[si] ?? now;
        const own = turn.at ? Date.parse(turn.at) : NaN;
        const at = own > day ? own : day;
        thread.items.push({ ref: { sessionId: s.id, turn: i }, ...(turn.id ? { id: turn.id } : {}), seq, at, done: t.done, status: t.status });
        named.push(thread);
      }
      if (named.length) byKey.set(`${s.id}#${i}`, named);
    }),
  );

  // The newest mark per thread, kept when it came after the thread's last mention.
  const marked = new Map<Group<Mention[]>, TopicMark>();
  for (const m of marks) {
    const t = parseTopic(m.topic);
    const area = t && groupOf(areas, t.area, embed, same);
    const thread = area && groupOf(area.items, t.thread, embed, same);
    if (thread && (marked.get(thread)?.at ?? -Infinity) < m.at) marked.set(thread, m);
  }

  const stateAt = (lastAt: number): TopicState => (now - lastAt < settings.quietDays * DAY ? "active" : now - lastAt < settings.archiveDays * DAY ? "quiet" : "archived");
  const rank: Record<TopicState, number> = { active: 2, quiet: 1, archived: 0 };
  const built = new Map<Group<Mention[]>, TopicThread>();
  const out: (TopicArea & { seq: number })[] = areas.map((a) => {
    const threads = a.items.map((g) => {
      // Oldest first by time, not by where a session sits in the list: callers put side threads after the main chat.
      g.items.sort((x, y) => x.at - y.at || x.seq - y.seq);
      const last = g.items.at(-1)!;
      let { at: lastAt, done } = last;
      const mark = marked.get(g);
      const after = mark && (mark.turn && last.id ? last.id <= mark.turn : last.at < mark.at);
      if (mark && after) {
        done = mark.done;
        if (!done) lastAt = Math.max(lastAt, mark.at);
      }
      const statuses = g.items.flatMap((m) => (m.status ? [{ text: m.status, ref: m.ref, at: m.at }] : []));
      const thread: TopicThread = { id: `${a.id} / ${g.id}`, area: a.id, name: topName(g.counts), names: [...g.counts.keys()], state: done ? "archived" : stateAt(lastAt), done, turns: g.items.map((m) => m.ref), lastAt, ...(statuses.length ? { status: statuses.at(-1)!.text } : {}), statuses };
      built.set(g, thread);
      return { thread, seq: last.seq };
    });
    threads.sort((x, y) => y.thread.lastAt - x.thread.lastAt || y.seq - x.seq);
    const best = threads.reduce<TopicState>((s, t) => (rank[t.thread.state] > rank[s] ? t.thread.state : s), "archived");
    return { id: a.id, name: topName(a.counts), names: [...a.counts.keys()], state: best, threads: threads.map((t) => t.thread), lastAt: Math.max(...threads.map((t) => t.thread.lastAt)), seq: Math.max(...threads.map((t) => t.seq)) };
  });
  out.sort((x, y) => y.lastAt - x.lastAt || y.seq - x.seq);
  const byTurn = new Map([...byKey].map(([k, gs]) => [k, gs.map((g) => built.get(g)!)]));
  return { areas: out.map(({ seq: _, ...a }) => a), byTurn };
}

/** Caps on the packet's topic list, so it can't grow without bound; each status shown is cut to `statusChars`. */
export const TOPIC_LIST = { threads: 30, areas: 20, statusChars: 60 };

/**
 * The packet's list of names in use, so the model reuses them: threads that aren't archived, newest first, then any
 * other areas by name. "" when there are none. Archived threads stay out, like any recency boost; a look-alike name
 * for one still merges back into it. With `statuses`, each live thread shows its current status, cut short, so the
 * model updates it instead of writing it blind.
 */
export function topicList(tree: TopicTree, caps: Partial<typeof TOPIC_LIST> = {}, statuses = false): string {
  const { threads: maxThreads, areas: maxAreas, statusChars } = { ...TOPIC_LIST, ...caps };
  const cut = (s: string) => (s.length > statusChars ? `${s.slice(0, statusChars - 1).trimEnd()}…` : s);
  const names = new Map(tree.areas.map((a) => [a.id, a.name]));
  const live = tree.areas
    .flatMap((a) => a.threads.filter((t) => t.state !== "archived"))
    .sort((x, y) => y.lastAt - x.lastAt)
    .slice(0, maxThreads);
  const listed = new Set(live.map((t) => t.area));
  const other = tree.areas.filter((a) => !listed.has(a.id)).slice(0, maxAreas);
  if (!live.length && !other.length) return "";
  const lines = ["Topic list (area / thread):"];
  if (live.length) lines.push(`Recent: ${live.map((t) => `${names.get(t.area)} / ${t.name}${statuses && t.status ? `: ${cut(t.status)}` : ""}`).join("; ")}`);
  if (other.length) lines.push(`Other areas: ${other.map((a) => a.name).join(", ")}`);
  return lines.join("\n");
}

/** The welcome back's settings. Hours are a setting in the web app. */
export const WELCOME = { gapHours: 8, threads: 3 };

export interface WelcomeOptions {
  /** When the user's last message was sent, in ms. Default: the newest session's time (its date, and HH:MM when given). */
  lastAt?: number;
  /** Hours since the last message before a welcome back; WELCOME.gapHours by default. */
  gapHours?: number;
  /** The wildcard thread's id last time, so the same one never comes twice in a row. */
  previous?: string;
}

export interface Welcome {
  /** Hours since the last message. */
  hours: number;
  /** The most recently active threads, newest first, up to WELCOME.threads. */
  threads: TopicThread[];
  /** Active threads left unnamed. */
  others: number;
  /** An older thread still open (quiet, not done), rotated each time. */
  wildcard?: TopicThread;
  /** The packet's note. */
  text: string;
}

const HOUR = 3_600_000;

/**
 * After a gap of `gapHours` or more: the active threads to catch up on and one quiet thread to bring back, as a note
 * for the packet. Deterministic: threads by recency, and the wildcard is the quiet thread after `previous` in the same
 * fixed order (most recently mentioned first), wrapping around. Undefined when the gap is short or nothing's open.
 */
export function welcomeBack(tree: TopicTree, now: number, options: WelcomeOptions & { lastAt: number }): Welcome | undefined {
  const hours = (now - options.lastAt) / HOUR;
  if (!(hours >= (options.gapHours ?? WELCOME.gapHours))) return undefined;
  const areaName = new Map(tree.areas.map((a) => [a.id, a.name]));
  const all = tree.areas.flatMap((a) => a.threads);
  // Newest first; on the same day, the later turn first; then by id, so the order never depends on anything else.
  const lastTurn = (t: TopicThread) => t.turns.at(-1)!;
  const order = (x: TopicThread, y: TopicThread) =>
    y.lastAt - x.lastAt || (lastTurn(x).sessionId === lastTurn(y).sessionId ? lastTurn(y).turn - lastTurn(x).turn : 0) || (x.id < y.id ? -1 : x.id > y.id ? 1 : 0);
  const active = all.filter((t) => t.state === "active").sort(order);
  const quiet = all.filter((t) => t.state === "quiet" && !t.done).sort(order);
  const threads = active.slice(0, WELCOME.threads);
  const after = quiet.findIndex((t) => t.id === options.previous);
  const pick = quiet[(after + 1) % (quiet.length || 1)];
  const wildcard = pick && pick.id !== options.previous ? pick : undefined;
  if (!threads.length && !wildcard) return undefined;
  const line = (t: TopicThread) => `${areaName.get(t.area)} / ${t.name}${t.status ? `: ${t.status}` : " (no status yet)"}`;
  const others = active.length - threads.length;
  const gap = hours < 48 ? `${Math.floor(hours)} hours` : `${Math.floor(hours / 24)} days`;
  const text = [
    `Welcome back: the user's last message was ${gap} ago. You may open with a short, friendly catch-up, a line or two like a friend would say it, not a list or a dashboard, then answer what they said.`,
    ...(threads.length ? ["Where things stand, most recent first:", ...threads.map((t) => `- ${line(t)}`)] : []),
    ...(others ? [`Plus ${others} other active ${others === 1 ? "thread" : "threads"}: don't name ${others === 1 ? "it" : "them"}, fold ${others === 1 ? "it" : "them"} into something like "plus a couple other things".`] : []),
    ...(wildcard ? [`An older thread still open: ${line(wildcard)}. Bring it back only if it fits what the user just said, with a fresh angle, not a reminder or a nag.`] : []),
  ].join("\n");
  return { hours, threads, others, wildcard, text };
}
