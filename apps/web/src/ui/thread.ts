// Side threads: the panel a branch opens in, its own box, and wrapping it up.

import { ATTACHED, replyText, rounds, STOPPED, type Attachment } from "../chat.ts";
import * as Demo from "../demo.ts";
import * as Files from "../files.ts";
import * as T from "../threads.ts";
import * as Store from "../store.ts";
import * as Outbox from "../outbox.ts";
import * as R from "../remembered.ts";
import { boxSent, chatLog, config, demoOn, dropUnsent, hooks, jobs, jobsLoaded, keepUnsent, logOpened, memoryOn, mutedRules, offers, offersLoaded, packetNotes, perms, saveChat, saveHooks, saveJobs, store, threadLane, threads, topicMarks, topicTimes, unsavedFiles } from "../state.ts";
import { saveToGitHub } from "../sync.ts";
import { $, el, input, log, narrow, notify, richText, sendError, setStatus } from "./dom.ts";
import { approver, hookChips, liveTurn, noteChip, pendingBubble, placeAsks, recordCard, renderLog, roundRow, toolCalls } from "./transcript.ts";
import { approveJob, jobCard } from "./jobs.ts";
import { awakeWhile, giveBackUnsent } from "./composer.ts";
import { attacher, fileStrip, showSavedFiles } from "./attachments.ts";
import { connection, embedder, missing, openSettings, spend } from "./settings.ts";
import { renderDemo, showDemoEnd } from "./demo.ts";

const threadPanel = $("thread");
export const threadLog = $("thread-log");
const threadForm = $<HTMLFormElement>("thread-form");
export const threadInput = $<HTMLTextAreaElement>("thread-input");
const threadSend = $<HTMLButtonElement>("thread-send");
const threadWrap = $<HTMLButtonElement>("thread-wrap");
const threadStatus = $("thread-status");
const threadPresence = $("thread-presence");
export let openThread: T.Thread | null = null;
let threadBusy = false;
let stopThread: (() => void) | undefined;
$("thread-stop").addEventListener("click", () => stopThread?.());
export const threadFiles = attacher(threadInput, $<HTMLInputElement>("thread-files"), $("thread-tray"), () => threadSync(), (m) => notify(threadStatus, m));
export const threadSync = () => {
  threadInput.style.height = "auto";
  threadInput.style.height = `${threadInput.scrollHeight}px`;
  threadSend.disabled = !threadInput.value.trim() && !threadFiles.files.length;
  $("thread-stop").hidden = !stopThread || !threadSend.disabled;
  threadSend.hidden = !$("thread-stop").hidden;
  threadWrap.disabled = threadBusy || !openThread?.turns.length;
};
threadInput.addEventListener("input", threadSync);
threadInput.addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.shiftKey && !event.isComposing && !narrow.matches) {
    event.preventDefault();
    threadForm.requestSubmit();
  }
});
const saveThreads = () => saveChat();

export function showThread(t: T.Thread) {
  openThread = t;
  threadPanel.hidden = false;
  threadStatus.textContent = "";
  threadPresence.textContent = t.wrap ? "wrapped up" : t.title || "off one message";
  threadLog.replaceChildren();
  const parent = el("div", "parent");
  const quote = el("div", "quote");
  quote.append(richText(t.parentText));
  parent.append(el("b", "", t.parentRole === "user" ? "You said" : "Beep said"), quote);
  threadLog.append(parent);
  const records = (n: number) => jobs.list.filter((j) => j.thread === t.id && j.status !== "running" && j.threadAt === n).map(jobCard);
  threadLog.append(...records(0));
  t.turns.forEach((turn, i) => (addThreadTurn(t, i, false), threadLog.append(...records(i + 1))));
  if (t.wrap) threadLog.append(recordCard(t, false));
  threadLog.scrollTop = threadLog.scrollHeight;
  placeAsks();
  void giveBackUnsent(t);
  threadSync();
  threadInput.focus();
}

function addThreadTurn(t: T.Thread, i: number, animate: boolean) {
  const turn = t.turns[i]!;
  const steps = turn.re ? t.steps?.[turn.re] : undefined;
  const said = steps?.some((s) => s.text) ? rounds(steps) : undefined;
  for (const r of said ?? []) threadLog.append(roundRow(r).row);
  const row = el("div", `row ${turn.role}`);
  const bubble = el("div", `bubble last${animate ? "" : " still"}`);
  bubble.append(richText((said ? replyText(turn.content, steps!) : turn.content).replace(ATTACHED, "")));
  row.append(bubble);
  if (ATTACHED.test(turn.content)) showSavedFiles(row, Store.storeKeys(turn));
  if (steps?.length && !said) row.append(...toolCalls(steps).parts);
  for (const n of R.notesFromSteps(steps, turn.re ?? "", T.threadSessionId(t), i - 1, t.day)) row.append(noteChip(n));
  if (turn.role === "user") row.append(...hookChips(turn.content));
  threadLog.append(row);
}

export function closeThread() {
  threadPanel.hidden = true;
  openThread = null;
  placeAsks();
}
$("thread-close").addEventListener("click", () => (closeThread(), narrow.matches || input.focus()));

threadForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  await threadFiles.ready();
  const t = openThread;
  const message = threadInput.value.trim();
  const files = threadFiles.files.slice();
  if (!t || (!message && !files.length)) return;
  if (demoOn() && !Demo.demoLeft()) return showDemoEnd();
  if (missing()) return openSettings("model");
  if (demoOn()) Demo.useDemoMessage(), renderDemo();
  const conn = connection();
  threadBusy = true;
  threadStatus.textContent = "";
  threadInput.value = "";
  threadFiles.clear();
  threadSync();
  const pending = el("div", "row user pending");
  pending.append(pendingBubble(message));
  if (files.length) pending.append(fileStrip(files));
  threadLog.append(pending);
  threadLog.scrollTop = threadLog.scrollHeight;
  boxSent(t.parent);
  const unsent = keepUnsent(message, files, t.parent);
  await awakeWhile(() => threadLane.run(() => threadReply(t, message, files, conn, pending, unsent)));
  saveToGitHub();
});

async function threadReply(t: T.Thread, message: string, files: Attachment[], conn: ReturnType<typeof connection>, pending: HTMLElement, unsent: string) {
  await logOpened;
  const shown = () => openThread === t;
  if (threadLane.state.failed) {
    pending.remove();
    Outbox.release(localStorage, unsent);
    if (shown()) await giveBackUnsent(t);
    return;
  }
  // Tool calls show live under the message while Beep works, the same list and bubbles the finished reply keeps.
  const liveRow = el("div", "row assistant");
  const live = liveTurn(liveRow);
  if (shown()) threadLog.append(pending, liveRow), (threadPresence.textContent = "typing…");
  const stop = new AbortController();
  stopThread = () => stop.abort(STOPPED);
  threadSync();
  try {
    const wasWrapped = !!t.wrap;
    await jobsLoaded;
    await offersLoaded;
    const began = Date.now();
    const { steps, message: sent } = await T.sendThreadTurn(t, chatLog, threads, message, {
      ...conn, store, permissions: perms, approve: approver(() => (shown() ? threadLog : log), stop.signal, "Side thread: "), spend, attachments: files, mutedRules, notes: packetNotes(), memory: memoryOn(), offers, embed: await embedder(), settings: config, review: config.get("review") === true, hooks, saveHooks,
      topicMarks, topicSettings: topicTimes(),
      onStep: (steps) => live.update(steps), jobs, approveJob, signal: stop.signal,
    });
    localStorage.setItem("beep:last-sent", String(Date.now())); // a side thread counts as talking, for the welcome back
    // Jobs that ended while this reply was on its way show after it.
    for (const j of jobs.list) if (j.thread === t.id && j.ended && j.ended >= began) j.threadAt = t.turns.length;
    saveJobs();
    if (steps.length) await Files.saveSteps(sent.id, steps).catch(() => {});
    if (!threads.includes(t)) threads.push(t);
    if (files.length) {
      await Files.saveFiles(sent.id, files).catch(() => {});
      for (const f of files) unsavedFiles[`attachments/threads/${t.id}/${f.name.replace(/[^\w.-]+/g, "-")}`] = f.data;
    }
    void saveThreads().then((kept) => kept && dropUnsent(unsent));
    pending.remove();
    live.remove();
    liveRow.remove();
    // The person may have opened another thread while this one waited; its log isn't on screen then.
    if (shown() && wasWrapped) showThread(t);
    else if (shown()) {
      addThreadTurn(t, t.turns.length - 2, false);
      addThreadTurn(t, t.turns.length - 1, true);
      for (const j of jobs.list.filter((j) => j.thread === t.id && j.threadAt === t.turns.length)) threadLog.querySelector(`[data-job="${j.id}"]`)?.remove(), threadLog.append(jobCard(j));
    }
    if (shown()) (threadPresence.textContent = t.title), (threadLog.scrollTop = threadLog.scrollHeight);
    renderLog();
  } catch (err) {
    threadLane.state.failed = true;
    pending.remove();
    live.remove();
    liveRow.remove();
    // Back in this thread's box now, or when it's opened again.
    Outbox.release(localStorage, unsent);
    if (!shown()) setStatus(stop.signal.aborted ? "Stopped. The message is back in its side thread's box." : `A side thread's message didn't go out: ${sendError(err)} It's back in that thread's box.`, stop.signal.aborted);
    else {
      await giveBackUnsent(t);
      if (!stop.signal.aborted) notify(threadStatus, sendError(err));
      threadPresence.textContent = t.title || "off one message";
    }
  } finally {
    stopThread = undefined;
    threadBusy = threadLane.state.waiting > 1;
    threadSync();
  }
}

threadWrap.addEventListener("click", async () => {
  const t = openThread;
  if (!t?.turns.length || threadBusy) return;
  if (missing()) return openSettings("model");
  threadBusy = true;
  threadSync();
  threadPresence.textContent = "wrapping up…";
  try {
    const after = chatLog.at(-1)?.id ?? t.parent;
    await T.wrapUp(t, after, { ...connection(), permissions: perms, spend });
    saveThreads();
    renderLog();
    showThread(t);
    saveToGitHub();
  } catch (err) {
    notify(threadStatus, sendError(err));
    threadPresence.textContent = t.title;
  } finally {
    threadBusy = false;
    threadSync();
  }
});
