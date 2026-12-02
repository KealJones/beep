// The sidebar's topics: core's topicTree (areas with their threads, each active, quiet or archived), plus the user's
// done and reopen marks, which live in this browser. A thread opens as a status page; dig mode lists core's history
// search hits. No DOM here, so it tests in Node.

import { currentSession, loopStates, rebuildLedger, refKey, SESSION_GAP, TOPIC_SETTINGS, turnKeys, WELCOME, type LoopState, type SearchResult, type Session, type TopicArea, type TopicMark, type TopicSettings, type TopicThread, type TopicTree } from "@beep/core";

/** What the sidebar shows: archived areas and threads only with the toggle on. */
export function visibleTopics(tree: TopicTree, showArchived: boolean): { area: TopicArea; threads: TopicThread[] }[] {
  return tree.areas
    .map((area) => ({ area, threads: area.threads.filter((t) => showArchived || t.state !== "archived") }))
    .filter(({ area, threads }) => threads.length && (showArchived || area.state !== "archived"));
}

/** A thread's badge: done, or its state. */
export const badge = (t: Pick<TopicThread, "state" | "done">) => (t.done ? "done" : t.state);

/**
 * The marks with this thread marked done (or reopened), replacing any earlier mark on it. `session` is the current
 * session and its length, so a mention later in it still counts as after the mark.
 */
export function markThread(marks: TopicMark[], area: TopicArea, thread: TopicThread, done: boolean, at: number, session?: { id: string; turns: number }): TopicMark[] {
  const names = new Set(area.names.flatMap((a) => thread.names.map((t) => `${a} / ${t}`)));
  return [...marks.filter((m) => !names.has(m.topic)), { topic: `${area.name} / ${thread.name}`, done, at, ...(session && { sessionId: session.id, turns: session.turns }) }];
}

/**
 * The live session as a mark records it: its id and length now, so a mention later in it counts as after the mark.
 * After a 30-minute break there's none: the next message starts a new session, and its turns' times say they're after.
 */
export function markSession(history: Session[], now: Date): { id: string; turns: number } | undefined {
  const live = currentSession(history, now);
  return live && live.idle < SESSION_GAP ? { id: live.session.id, turns: live.session.turns.length } : undefined;
}

/** The day a session is shown under: its date (a day id, or a turn-log session's start), else its id. */
const sessionDay = (sessions: Session[], id: string) => sessions.find((s) => s.id === id)?.date ?? id;

/** Imported turns keep only topics that are strings and a date that's a string, so bad data can't reach topicTree. */
export function cleanTopics(history: Session[]): void {
  for (const s of history)
    for (const t of s.turns as (Session["turns"][number] & Record<string, unknown>)[]) {
      if ("topics" in t) {
        const ok = Array.isArray(t.topics) ? t.topics.filter((x): x is string => typeof x === "string") : [];
        if (ok.length) t.topics = ok;
        else delete t.topics;
      }
      if ("date" in t && typeof t.date !== "string") delete t.date;
    }
}

/** The time settings as saved in this browser, core's defaults where unset or unreadable. */
export function topicSettings(store: Pick<Storage, "getItem">): TopicSettings {
  const read = (key: string, fallback: number) => {
    const n = Number(store.getItem(key));
    return n > 0 ? n : fallback;
  };
  return { quietDays: read("beep:topic-quiet", TOPIC_SETTINGS.quietDays), archiveDays: read("beep:topic-archive", TOPIC_SETTINGS.archiveDays) };
}

/** Hours since the last message before a welcome back, as saved in this browser; 0 is off. */
export function welcomeHours(store: Pick<Storage, "getItem">): number {
  const n = Number(store.getItem("beep:welcome-hours") ?? WELCOME.gapHours);
  return n >= 0 ? n : WELCOME.gapHours;
}

/**
 * The welcome back's options for this message, or undefined for none: when the gap is off, or when nothing records when
 * the last message went out (lastSentAt). Turns carry no time of their own and a session's date is only its day, so with no metered
 * call there's nothing reliable to time the gap from, and it's skipped rather than guessed.
 */
export function welcomeFor(gapHours: number, lastAt: number | undefined, previous?: string | null) {
  if (!gapHours || lastAt === undefined) return undefined;
  return { gapHours, lastAt, ...(previous ? { previous } : {}) };
}

/**
 * When the last message went out, from the main chat or a side thread: the later of the time saved on each send
 * ("beep:last-sent") and the newest API call any saved main-chat turn records. Undefined when neither exists.
 */
export function lastSentAt(store: Pick<Storage, "getItem">, packets: Record<string, { calls?: { at: number }[] }>): number | undefined {
  const saved = Number(store.getItem("beep:last-sent"));
  const called = lastMessageAt(packets);
  if (!(saved > 0)) return called;
  return called === undefined ? saved : Math.max(saved, called);
}

/** Keeps a welcome back's wildcard for next time, or clears it when this one had none, so a lone quiet thread comes back. */
export function rememberWildcard(store: Pick<Storage, "setItem" | "removeItem">, welcome?: { wildcard?: { id: string } }) {
  if (!welcome) return;
  if (welcome.wildcard) store.setItem("beep:welcome-wildcard", welcome.wildcard.id);
  else store.removeItem("beep:welcome-wildcard");
}

/** When the last message went out: the newest API call any saved turn records. Undefined before the cost meter. */
export function lastMessageAt(packets: Record<string, { calls?: { at: number }[] }>): number | undefined {
  let last: number | undefined;
  for (const p of Object.values(packets)) for (const c of p.calls ?? []) if (last === undefined || c.at > last) last = c.at;
  return last;
}

const clip = (text: string, n: number) => {
  const t = text.replace(/\s+/g, " ").trim();
  return t.length > n ? `${t.slice(0, n - 1).trimEnd()}…` : t;
};

/** A thread's status page: where it stands, where it was left off, what's unsettled, and its status lines. */
export interface ThreadPage {
  title: string;
  status?: string;
  /** The thread's last exchange, short, keyed to its user turn. */
  leftOff?: { key: string; day: string; you: string; reply?: string };
  /** Offers and questions still open (the offers ledger's) from replies in this thread, oldest first, keyed to the reply. */
  unsettled: { key: string; text: string }[];
  /** Status lines, newest first, each keyed to the user turn whose reply wrote it. */
  timeline: { key: string; day: string; text: string }[];
}

/** `sessions` is everything the tree was built from, side threads included; `offers`, every offer's state (the app's, or read from them). */
export function threadPage(area: TopicArea, thread: TopicThread, sessions: Session[], now = new Date(), offers: LoopState[] = loopStates(rebuildLedger(sessions), sessions)): ThreadPage {
  const turnAt = (key: { sessionId: string; turn: number }) => sessions.find((s) => s.id === key.sessionId)?.turns[key.turn];
  // Keys are turn IDs where the turns have them (the turn log's), so a jump finds the row wherever sessions split.
  const keyOf = turnKeys(sessions);
  const last = thread.turns.at(-1);
  const you = last && turnAt(last);
  const reply = last && turnAt({ ...last, turn: last.turn + 1 });
  const mine = new Set(thread.turns.map(refKey));
  return {
    title: `${area.name} / ${thread.name}`,
    ...(thread.status ? { status: thread.status } : {}),
    ...(last && you ? { leftOff: { key: keyOf(last), day: dayName(sessionDay(sessions, last.sessionId), now), you: clip(you.content, 160), ...(reply?.role === "assistant" ? { reply: clip(reply.content, 200) } : {}) } } : {}),
    unsettled: offers.filter((l) => l.status === "open" && mine.has(refKey({ ...l.from, turn: l.from.turn - 1 }))).map((l) => ({ key: keyOf(l.from), text: clip(l.text, 200) })),
    timeline: [...thread.statuses].reverse().map((s) => ({ key: keyOf(s.ref), day: dayName(sessionDay(sessions, s.ref.sessionId), now), text: s.text })),
  };
}

/** One dig-mode hit: the turn to jump to, its day, the threads it was filed under, and a snippet around the match. */
export interface DigHit {
  key: string;
  day: string;
  threads: string[];
  snippet: { before: string; match: string; after: string };
  /** The search marks it low confidence, as search_history would. */
  weak: boolean;
}

/** core's searchResults as dig-mode hits, best first. The snippet comes from the unit's turn with most of the query's words. */
export function digHits(results: SearchResult[], query: string, tree: TopicTree, sessions: Session[], now = new Date()): DigHit[] {
  // Word starts, so "merging" still finds "merge" the way the search's stemmer does.
  const words = [...new Set(query.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? [])].map((w) => w.slice(0, 5));
  const areaName = new Map(tree.areas.map((a) => [a.id, a.name]));
  return results.map(({ segment, strong }) => {
    const turns = sessions.find((s) => s.id === segment.sessionId)?.turns ?? segment.turns;
    let best = segment.start;
    let score = -1;
    for (let i = segment.start; i <= segment.end && i < turns.length; i++) {
      const text = turns[i]!.content.toLowerCase();
      const n = words.filter((w) => text.includes(w)).length;
      if (n > score) (best = i), (score = n);
    }
    const names = new Set<string>();
    for (let i = segment.start; i <= segment.end; i++) {
      const user = turns[i]?.role === "user" ? i : i - 1;
      for (const t of tree.byTurn.get(`${segment.sessionId}#${user}`) ?? []) names.add(`${areaName.get(t.area)} / ${t.name}`);
    }
    const text = (turns[best]?.content ?? "").replace(/\s+/g, " ");
    const low = text.toLowerCase();
    const at = Math.min(...words.map((w) => low.indexOf(w)).filter((i) => i >= 0));
    const snippet = Number.isFinite(at)
      ? (() => {
          const end = at + (low.slice(at).match(/^[\p{L}\p{N}]+/u)?.[0].length ?? 0);
          const start = Math.max(0, at - 50);
          return { before: (start ? "…" : "") + text.slice(start, at), match: text.slice(at, end), after: text.slice(end, end + 90) + (end + 90 < text.length ? "…" : "") };
        })()
      : { before: clip(text, 140), match: "", after: "" };
    return { key: turns[best]?.id ?? `${segment.sessionId}#${best}`, day: dayName(sessionDay(sessions, segment.sessionId), now), threads: [...names], snippet, weak: !strong };
  });
}

/** "Today", "Yesterday", or "Wed, Nov 25" for a session id like "2026/11/25 (Wed)". */
export function dayName(id: string, now = new Date()): string {
  const m = id.match(/^(\d{4})\/(\d{2})\/(\d{2})/);
  if (!m) return id;
  const day = new Date(+m[1]!, +m[2]! - 1, +m[3]!);
  const diff = Math.round((new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime() - day.getTime()) / 86_400_000);
  if (diff === 0) return "Today";
  if (diff === 1) return "Yesterday";
  return day.toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", ...(day.getFullYear() !== now.getFullYear() && { year: "numeric" }) });
}
