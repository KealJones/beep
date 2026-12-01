// The sidebar's topics: core's topicTree (areas with their threads, each active, quiet or archived), plus the user's
// done and reopen marks, which live in this browser. No DOM here, so it tests in Node.

import { TOPIC_SETTINGS, type Session, type TopicArea, type TopicMark, type TopicSettings, type TopicThread, type TopicTree } from "@beep/core";
import { dayLabel } from "./chat.ts";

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
 * Today's session as a mark records it: its id and length now. Before today's first message there's no session yet,
 * so it's today's id with 0 turns, and every mention later today counts as after the mark.
 */
export function markSession(history: Session[], now: Date): { id: string; turns: number } {
  const id = dayLabel(now);
  return { id, turns: history.find((s) => s.id === id)?.turns.length ?? 0 };
}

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
