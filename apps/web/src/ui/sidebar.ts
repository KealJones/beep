// The sidebar: topics and their status pages, search, loops, what Beep remembers, the look-back's timeline and the cost.

import { byDay, compareCost, MINUTE, priceOf, searchResults, sessionsOf, tapOffer, topicTree, GIST_CUE, type CostTurn, type LoopState, type TopicArea, type TopicThread } from "@beep/core";
import { PROFILE } from "../chat.ts";
import * as T from "../threads.ts";
import type * as R from "../remembered.ts";
import { FILES_KEY } from "../tools.ts";
import { badge, dayName, digHits, markThread, threadPage, visibleTopics } from "../topics.ts";
import { busy, chatLog, config, forget, keptNotes, loopState, loopTurn, noteMarks, offers, packets, refreshLoops, saveChat, saveMarks, saveOffers, setTopicMarks, threads, topicMarks, topicTimes } from "../state.ts";
import { saveToGitHub } from "../sync.ts";
import { $, app, BIN, btn, el, narrow, PENCIL, scrim, search, sidebar } from "./dom.ts";
import { jumpAny, jumpTo, renderLog } from "./transcript.ts";
import { showThread } from "./thread.ts";
import { embedLoaded } from "./settings.ts";

export function setSidebar(open: boolean) {
  app.classList.toggle("side-open", open);
  sidebar.classList.toggle("open", open);
  scrim.hidden = !(open && narrow.matches);
  $("open-side").setAttribute("aria-expanded", String(open));
  if (!narrow.matches) config.set("sidebar", open);
  if (open) renderSidebar();
}
$("open-side").addEventListener("click", () => setSidebar(!app.classList.contains("side-open")));
$("close-side").addEventListener("click", () => setSidebar(false));
scrim.addEventListener("click", () => setSidebar(false));

for (const tab of ["topics", "loops", "data"]) {
  $(`tab-${tab}`).addEventListener("keydown", (e) => {
    const step = { ArrowRight: 1, ArrowLeft: 2 }[e.key];
    if (!step) return;
    const all = ["topics", "loops", "data"];
    const to = $(`tab-${all[(all.indexOf(tab) + step) % 3]}`);
    to.focus();
    to.click();
  });
  $(`tab-${tab}`).addEventListener("click", () => {
    for (const t of ["topics", "loops", "data"]) {
      $(`tab-${t}`).setAttribute("aria-selected", String(t === tab));
      $(`panel-${t}`).hidden = t !== tab;
    }
  });
}

export function renderSidebar() {
  renderTopics();
  renderResults();
  renderLoops();

  // Remembered notes, newest first, and the look-back's timeline: each opens where it came from, the pencil edits it
  // and the bin removes it.
  const all = keptNotes().reverse();
  const notes = all.filter((n) => n.cue !== GIST_CUE);
  $("notes").replaceChildren(...notes.map((n) => noteRow(n, `${n.topic}: ${n.value}`)));
  $("timeline").replaceChildren(...all.filter((n) => n.cue === GIST_CUE).map((n) => noteRow(n, n.value)));
  if (!notes.length) $("notes").append(el("li", "hint", "When you ask Beep to remember something, it shows up here."));
  if (!$("timeline").children.length) $("timeline").append(el("li", "hint", "After a chat goes quiet, a line for each stretch of it shows up here."));

  // Data
  // shortcut: counts the log and the shell's saved files, not packets or the shell's clones in IndexedDB; add navigator.storage.estimate() if that matters.
  // The log is in IndexedDB: its JSON is about its text plus ~150 characters a turn.
  const bytes = [FILES_KEY].reduce((n, k) => n + (localStorage.getItem(k)?.length ?? 0), 0) + chatLog.reduce((n, t) => n + t.content.length + 150, 0);
  const days = byDay(chatLog);
  $("stats").replaceChildren(stat(chatLog.length, "messages"), stat(days.length, "days"), stat(`${bytes ? Math.max(1, Math.round(bytes / 1024)) : 0} KB`, "stored"));
  renderCost();
  $("days").replaceChildren(...days.reverse().map(({ day, turns }) => {
    const li = el("li");
    const go = btn("go", dayName(day));
    go.append(el("small", "", ` · ${turns.length} messages`));
    go.addEventListener("click", () => jumpTo(turns[0]!.id));
    const del = btn("icon");
    del.setAttribute("aria-label", `Delete ${dayName(day)}`);
    del.innerHTML = BIN;
    del.addEventListener("click", () => {
      if (busy() || !confirm(`Delete everything from ${dayName(day)}, and the notes Beep made from it? This can't be undone.`)) return;
      forget(turns);
      saveChat();
      renderLog();
      renderSidebar();
    });
    li.append(go, del);
    return li;
  }));
}

/** One remembered note in the sidebar: opens where it came from, edits in place, and the bin removes it. */
function noteRow(n: R.SavedNote, text: string) {
  const li = el("li");
  const go = btn("go", text);
  go.append(el("small", "", ` · ${n.date ?? ""}`));
  // A side thread's note opens its thread, since its turns have no row in the main chat.
  const thread = n.thread && threads.find((t) => t.id === n.thread);
  go.addEventListener("click", () => {
    if (!thread) return jumpTo(n.id);
    if (narrow.matches) setSidebar(false);
    showThread(thread);
  });
  const edit = btn("icon");
  edit.setAttribute("aria-label", `Edit the note ${n.topic}`);
  edit.innerHTML = PENCIL;
  edit.addEventListener("click", () => {
    const box = Object.assign(el("input", "note-edit") as HTMLInputElement, { value: n.value });
    box.setAttribute("aria-label", `New value for ${n.topic}`);
    let done = false;
    const finish = (save: boolean) => {
      if (done) return;
      done = true;
      const value = box.value.replace(/\s+/g, " ").trim();
      if (save && value && value !== n.value) editNote(n.key, value);
      else renderSidebar();
    };
    box.addEventListener("keydown", (e) => (e.key === "Enter" ? finish(true) : e.key === "Escape" ? finish(false) : undefined));
    box.addEventListener("blur", () => finish(true));
    li.replaceChildren(box);
    box.focus();
  });
  const del = btn("icon");
  del.setAttribute("aria-label", `Remove the note ${n.topic}`);
  del.innerHTML = BIN;
  del.addEventListener("click", () => markNote(n.key, true));
  li.append(go, edit, del);
  return li;
}

/** Changes a remembered note's value for later packets, everywhere it shows. Its key stays, so the edit syncs like a removal. */
function editNote(key: string, value: string) {
  noteMarks[key] = { removed: false, value, at: Date.now() };
  saveMarks();
  for (const chip of document.querySelectorAll<HTMLElement>(".note-chip")) if (chip.dataset.note === key) chip.dispatchEvent(new Event("redraw"));
  renderSidebar();
}

/** Removes a remembered note from later packets, or puts it back, everywhere it shows. */
export function markNote(key: string, removed: boolean) {
  noteMarks[key] = { ...noteMarks[key], removed, at: Date.now() };
  saveMarks();
  for (const chip of document.querySelectorAll<HTMLElement>(".note-chip")) if (chip.dataset.note === key) chip.dispatchEvent(new Event("redraw"));
  renderSidebar();
  saveToGitHub();
}

/** Open loops, newest first; archived, taken-up and turned-down ones only behind the toggle, each with a way back. */
function renderLoops() {
  refreshLoops();
  const row = (l: LoopState) => {
    const li = el("li");
    const go = btn("go", l.text);
    const said = l.mentions.length ? ` · brought up ${l.mentions.length === 1 ? "once" : "twice"}` : "";
    const state = l.status === "taken" ? " · taken up" : l.status === "declined" ? " · turned down" : l.status === "archived" && l.fresh ? " · starting fresh" : "";
    go.append(el("small", "", ` · ${l.date ? dayName(l.date) : "earlier"}${said}${state}`));
    go.addEventListener("click", () => jumpTo(loopTurn(l.from)));
    li.append(go);
    if (l.status === "archived") {
      // Bringing it back also ends "start fresh": only archived offers are kept out of the packet.
      const back = btn("replies", l.fresh ? "Bring back, stop starting fresh" : "Bring back");
      back.addEventListener("click", () => tapLoop(l.key, "kept"));
      li.append(back);
    } else if (l.closedAt && l.status !== "open") {
      const reopen = btn("replies", "Reopen");
      reopen.addEventListener("click", () => tapLoop(l.key, "reopened"));
      li.append(reopen);
    }
    return li;
  };
  const open = loopState.filter((l) => l.status === "open").reverse();
  const archived = loopState.filter((l) => l.status !== "open").reverse();
  $("loops").replaceChildren(...open.map(row));
  if (!open.length) $("loops").append(el("li", "hint", "Offers you haven't answered yet show up here."));
  $("archived-count").textContent = String(archived.length);
  $("archived").hidden = !$<HTMLInputElement>("show-archived-loops").checked;
  $("archived").replaceChildren(...archived.map(row));
}
$("show-archived-loops").addEventListener("change", renderLoops);

/** Records a "keep it", "start fresh" or "reopen" tap (or its undo) in the ledger, which the next packet and the sidebar go by. */
function tapLoop(key: string, status: "kept" | "unkept" | "fresh" | "unfresh" | "reopened") {
  refreshLoops(); // Caught up first, so a rebuild replays the tap after the same turn.
  if (!tapOffer(offers, key, status)) return;
  saveOffers();
  refreshLoops();
  if (app.classList.contains("side-open")) renderLoops();
  saveToGitHub();
}

// Topics: areas with their threads nested under them, newest first, each with its state. Archived ones show only with
// the toggle on. Tapping a thread opens its status page and tapping an area lists its threads with their status lines;
// Done archives a thread at once, Reopen makes it active again.
$("show-archived").addEventListener("change", () => renderTopics());
/** The status page open in the sidebar, by area and thread id; null for the tree. */
let topicPage: { area: string; thread?: string } | null = null;
const openPage = (page: typeof topicPage) => {
  topicPage = page;
  renderTopics();
};
const topicSessions = () => [...sessionsOf(chatLog), ...T.threadSessions(threads)];
const currentTree = (sessions = topicSessions()) => topicTree(sessions, { embed: embedLoaded, marks: topicMarks, now: Date.now(), settings: topicTimes() });

function renderTopics() {
  const box = $("topics");
  const pageBox = $("topic-page");
  const showArchived = $<HTMLInputElement>("show-archived");
  const sessions = topicSessions();
  const tree = currentTree(sessions);
  const area = topicPage && tree.areas.find((a) => a.id === topicPage!.area);
  const thread = area && topicPage?.thread !== undefined ? area.threads.find((t) => t.id === topicPage!.thread) : undefined;
  if (area && (topicPage?.thread === undefined || thread)) {
    box.hidden = true;
    pageBox.hidden = false;
    pageBox.replaceChildren(...(thread ? threadPageNodes(area, thread, sessions) : areaPageNodes(area, showArchived.checked)));
    return;
  }
  topicPage = null;
  box.hidden = false;
  pageBox.hidden = true;
  const shown = visibleTopics(tree, showArchived.checked);
  box.replaceChildren(...shown.map(({ area, threads: list }) => {
    const div = el("div", "area");
    const head = el("div", "area-head");
    const open = btn("", area.name);
    open.addEventListener("click", () => openPage({ area: area.id }));
    head.append(open, el("span", `badge ${area.state}`, area.state));
    const ul = el("ul");
    for (const t of list) ul.append(threadRow(area, t, false));
    div.append(head, ul);
    return div;
  }));
  if (!shown.length) box.append(el("p", "hint", tree.areas.length ? "Nothing active. Show archived to see older topics." : "Topics show up here once you've chatted a bit."));
}

/** A thread in a list: its name (opens its status page), its status line when asked, its badge, and Done or Reopen. */
function threadRow(area: TopicArea, t: TopicThread, withStatus: boolean) {
  const li = el("li");
  const name = btn("name", t.name);
  name.append(el("small", "", String(t.turns.length)));
  if (withStatus) name.append(el("span", "status", t.status ?? "No status yet"));
  name.addEventListener("click", () => openPage({ area: area.id, thread: t.id }));
  const mark = btn("mark", t.done ? "Reopen" : "Done");
  mark.setAttribute("aria-label", `${t.done ? "Reopen" : "Mark done"}: ${area.name} / ${t.name}`);
  mark.addEventListener("click", () => {
    const now = new Date();
    setTopicMarks(markThread(topicMarks, area, t, !t.done, now.getTime(), chatLog.at(-1)?.id));
    localStorage.setItem("beep:topic-marks", JSON.stringify(topicMarks));
    renderTopics();
  });
  li.append(name, el("span", `badge ${badge(t)}`, badge(t)), mark);
  return li;
}

const backButton = (text: string, to: typeof topicPage) => {
  const b = btn("back", `← ${text}`);
  b.addEventListener("click", () => openPage(to));
  return b;
};

/** A list of tappable lines, each jumping to the turn it came from. */
function jumpList(items: { key: string; day?: string; text: string }[], empty: string) {
  const list = el("ol", "results");
  if (!items.length) list.append(el("li", "hint", empty));
  for (const item of items) {
    const b = btn();
    if (item.day) b.append(el("small", "", item.day));
    b.append(el("span", "", item.text));
    b.addEventListener("click", () => jumpAny(item.key));
    const li = el("li");
    li.append(b);
    list.append(li);
  }
  return list;
}

function areaPageNodes(area: TopicArea, showArchived: boolean): Node[] {
  const head = el("h3", "", area.name);
  head.append(" ", el("span", `badge ${area.state}`, area.state));
  const ul = el("ul");
  for (const t of area.threads.filter((t) => showArchived || t.state !== "archived")) ul.append(threadRow(area, t, true));
  const hidden = showArchived ? 0 : area.threads.filter((t) => t.state === "archived").length;
  return [backButton("Topics", null), head, ul, ...(hidden ? [el("p", "hint", `${hidden} archived. Show archived to see ${hidden === 1 ? "it" : "them"}.`)] : [])];
}

function threadPageNodes(area: TopicArea, thread: TopicThread, sessions: ReturnType<typeof topicSessions>): Node[] {
  refreshLoops();
  const page = threadPage(area, thread, sessions, new Date(), loopState);
  const head = el("h3", "", page.title);
  head.append(" ", el("span", `badge ${badge(thread)}`, badge(thread)));
  const left = page.leftOff;
  return [
    backButton(area.name, { area: area.id }),
    head,
    el("p", "now", page.status ?? "No status yet. The next reply on this thread writes one."),
    el("h4", "", "Where you left off"),
    jumpList(left ? [{ key: left.key, day: left.day, text: `You: ${left.you}${left.reply ? `\nBeep: ${left.reply}` : ""}` }] : [], "Nothing yet."),
    el("h4", "", "Unsettled"),
    jumpList(page.unsettled, "Nothing open."),
    el("h4", "", "Status lines"),
    jumpList(page.timeline, "None yet."),
  ];
}

/** Beep's real bill since the meter started, next to a classic chat that resends everything, at both cache lifetimes. */
function renderCost() {
  const turns: CostTurn[] = chatLog.flatMap((t, i) => {
    if (t.role !== "user") return [];
    const p = packets[t.id];
    const answer = chatLog[i + 1]?.re === t.id ? chatLog[i + 1]!.content : undefined;
    return [{ model: p?.model, message: t.content, answer, context: p?.context, calls: p?.calls }];
  });
  const short = compareCost(turns, { ttl: 5 * MINUTE });
  const long = compareCost(turns, { ttl: 60 * MINUTE });
  if (!short.turns) return $("cost").replaceChildren(el("p", "hint", "Starts counting with your next message: what it really costs here, next to what a classic chat that resends everything would."));
  const top = Math.max(short.beep, short.classic, long.classic);
  const row = (label: string, usd: number, us = false) => {
    const r = el("div", `row${us ? " us" : ""}`);
    const bar = el("div", "bar");
    bar.style.width = `${Math.max(1, (usd / top) * 100)}%`;
    r.append(el("span", "", label), el("b", "", `$${usd < 1 ? usd.toFixed(3) : usd.toFixed(2)}`), bar);
    return r;
  };
  const models = [...new Set(turns.filter((t) => t.calls?.length).map((t) => priceOf(t.model ?? "").name))].join(" and ");
  const times = short.classic / (short.beep || Infinity);
  $("cost").replaceChildren(
    row("Beep", short.beep, true),
    row("Classic chat, 5-minute cache", short.classic),
    row("Classic chat, 1-hour cache", long.classic),
    el("p", "hint", `${short.turns} ${short.turns === 1 ? "turn" : "turns"} counted, at ${models} prices.${times >= 1.05 ? ` A classic chat costs ${times.toFixed(1)}x as much here:` : ""} it resends the whole chat every turn (up to ${Math.round(short.peak / 1000)}K tokens), reading it from cache when the last message was recent and paying to cache it again when not.${short.compactions ? ` It would have compacted ${short.compactions} ${short.compactions === 1 ? "time" : "times"}.` : ""}`),
  );
}

const stat = (value: string | number, label: string) => {
  const d = el("div");
  d.append(el("b", "", String(value)), el("span", "", label));
  return d;
};

// Dig mode: core's searchResults, the search the packet and search_history run, over everything (side threads and
// archived topics included), with more hits than the tool returns.
const DIG_RESULTS = 20;
$("dig").addEventListener("click", () => {
  const box = $("dig-box");
  box.hidden = !box.hidden;
  $("dig").setAttribute("aria-expanded", String(!box.hidden));
  if (box.hidden) search.value = "";
  else search.focus();
  renderResults();
});

function renderResults() {
  const q = search.value.trim();
  const list = $("results");
  list.replaceChildren();
  if (!q) return;
  const sessions = topicSessions();
  const hits = digHits(searchResults(sessions, q, { ...PROFILE, searchResults: DIG_RESULTS }, embedLoaded), q, currentTree(sessions), sessions);
  if (!hits.length) list.append(el("li", "hint", "Nothing found."));
  for (const h of hits) {
    const b = btn(h.weak ? "weak" : "");
    b.append(el("small", "", [h.day, ...h.threads].join(" · ")));
    const text = el("span", "", h.snippet.before);
    if (h.snippet.match) text.append(el("mark", "", h.snippet.match), h.snippet.after);
    b.append(text);
    b.addEventListener("click", () => jumpAny(h.key));
    const li = el("li");
    li.append(b);
    list.append(li);
  }
}
let digTimer: ReturnType<typeof setTimeout> | undefined;
search.addEventListener("input", () => {
  clearTimeout(digTimer);
  digTimer = setTimeout(renderResults, 200);
});
