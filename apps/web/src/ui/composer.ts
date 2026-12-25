// The main chat's box: sending a message, waiting for its reply, and giving back one that didn't go out.

import { sessionsOf, SESSION_GAP, sessionsToLookBack } from "@beep/core";
import { dayLabel, lookBackSession, packetRecord, replyText, sendTurn, STOPPED, type Attachment, type Step } from "../chat.ts";
import * as Demo from "../demo.ts";
import * as Files from "../files.ts";
import * as T from "../threads.ts";
import * as Voice from "../voice.ts";
import * as Outbox from "../outbox.ts";
import { lastSentAt, rememberWildcard, welcomeFor } from "../topics.ts";
import * as Sounds from "../sounds.ts";
import { boxSent, chatLog, config, demoOn, dropUnsent, hooks, inBox, jobs, jobsLoaded, keepUnsent, keptNotes, logOpened, lookBack, mainLane, memoryOn, mutedRules, offers, offersLoaded, packetNotes, packets, packetsLoaded, perms, refreshLoops, saveChat, saveHooks, saveJobs, saveLookBack, saveOffers, store, TAB, threads, topicMarks, topicTimes } from "../state.ts";
import { saveToGitHub } from "../sync.ts";
import { $, app, el, form, input, log, narrow, send, sendError, setStatus } from "./dom.ts";
import { addTurn, approver, liveTurn, pendingBubble, showTyping } from "./transcript.ts";
import { approveJob, placeJobs } from "./jobs.ts";
import { attacher, fileStrip, keepFiles } from "./attachments.ts";
import { openThread, threadFiles, threadInput, threadSync } from "./thread.ts";
import { renderSidebar } from "./sidebar.ts";
import { connection, embedder, missing, openSettings, rawTurns, spend } from "./settings.ts";
import { renderDemo, showDemoEnd } from "./demo.ts";
import { callButton, hangUp, stopDictating } from "./voice.ts";

let lookingBack = false;
/**
 * Reads the main chat's sessions that went quiet and haven't been read, oldest first, a couple at a time (after each
 * reply and at load), so catching up on an old chat spreads out instead of eating the hour's spending cap at once.
 * Claude only (lookBackSession); a failed one is tried again next time.
 */
async function lookBackNow() {
  if (lookingBack || !memoryOn()) return;
  lookingBack = true;
  try {
    const done = new Set(lookBack.done);
    // shortcut: two sessions per run; a backlog of hundreds takes that many replies or reloads to clear.
    for (const s of sessionsToLookBack(sessionsOf(chatLog), (s) => done.has(s.id), new Date(), SESSION_GAP).slice(0, 2)) {
      const saved = await lookBackSession(s, keptNotes(), { ...connection(), spend, permissions: perms, personal: config.get("remember-personal") === true });
      // Deleted while it was being read: nothing from it is kept.
      if (!saved || !s.turns.every((t) => chatLog.some((x) => x.id === t.id))) break;
      lookBack.notes.push(...saved);
      lookBack.done.push(s.id);
      saveLookBack();
    }
  } catch {
    // Tried again after the next reply.
  } finally {
    lookingBack = false;
  }
}
// And at load, once the saved chat is in: what went quiet since this page last ran.
void packetsLoaded.then(() => lookBackNow());

export const sync = () => {
  const typed = !!input.value.trim() || mainFiles.files.length > 0;
  // An empty box offers a call; the first character swaps in send. A call in progress keeps its hang-up button.
  // While a reply is on its way, an empty box offers to stop it; typing brings send back, to queue the next message.
  stopButton.hidden = !stopReply || typed || !!hangUp;
  callButton.hidden = !stopButton.hidden || !Voice.canCall || (typed && !hangUp);
  send.hidden = !callButton.hidden || !stopButton.hidden;
  input.closest(".pill")!.classList.toggle("typed", typed && !hangUp);
  send.disabled = !typed;
  // Measure after the class flips: .typed adds padding, and a height taken before clearing it leaves the empty box too tall.
  input.style.height = "auto";
  input.style.height = `${input.scrollHeight}px`;
};
const stopButton = $("stop");
/** Stops the reply on its way in the main chat; undefined when there's none to stop. */
let stopReply: (() => void) | undefined;
stopButton.addEventListener("click", () => stopReply?.());
/** Puts a message that didn't go out back in a box, after anything already there. */
const putBack = (box: HTMLTextAreaElement, message: string) => (box.value = box.value.trim() ? `${box.value}\n\n${message}` : message);
input.addEventListener("input", sync);
input.addEventListener("keydown", (event) => {
  // Enter sends on a keyboard; on phones the return key adds a line and the button sends.
  if (event.key === "Enter" && !event.shiftKey && !event.isComposing && !narrow.matches) {
    event.preventDefault();
    form.requestSubmit();
  }
});

form.addEventListener("submit", (event) => {
  event.preventDefault();
  void mainFiles.ready().then(() => {
    stopDictating?.();
    return ask(input.value.trim());
  });
});
/** Puts messages a closed page (or a failed side thread) never got an answer to back in their box. Never sends them. */
export async function giveBackUnsent(t?: T.Thread): Promise<boolean> {
  const held = (await navigator.locks?.query())?.held ?? [];
  if (t && openThread !== t) return false;
  const back = Outbox.claim(localStorage, new Set([TAB, ...held.map((l) => l.name?.replace("beep-tab:", "") ?? "")]), TAB, t?.parent);
  for (const w of back) {
    const files = (await Files.loadFiles(Outbox.filesKey(w.id)).catch(() => undefined)) ?? [];
    putBack(t ? threadInput : input, w.text);
    const box = t ? threadFiles : mainFiles;
    if (files.length) box.restore([...box.files, ...files]);
    inBox.set(w.id, w.parent);
  }
  if (!back.length) return false;
  t ? threadSync() : sync();
  return true;
}

/** Sends one message and shows the reply. Returns the reply, or null when nothing was sent, it failed, or `signal` cancelled it. */
export async function ask(message: string, voice = false, signal?: AbortSignal): Promise<string | null> {
  const files = voice ? [] : mainFiles.files.slice();
  if (!message && !files.length) return null;
  if (demoOn() && !Demo.demoLeft()) {
    showDemoEnd();
    return null;
  }
  if (missing()) {
    setStatus(missing());
    openSettings("model");
    return null;
  }
  if (demoOn()) {
    Demo.useDemoMessage();
    renderDemo();
  }
  Sounds.beepIfNew(() => JSON.stringify([chatLog, message]));
  const conn = connection();
  setStatus("");
  if (!voice) input.value = "";
  sync();
  // The message shows right away like a sent text; it's only saved once the reply is back.
  if (!voice) mainFiles.clear();
  const pending = el("div", "row user pending");
  pending.append(pendingBubble(message, voice));
  if (files.length) pending.append(fileStrip(files));
  log.querySelector(".empty")?.remove();
  log.append(pending);
  log.scrollTop = log.scrollHeight;
  // A cancelled turn (a call heard more words before the reply came) leaves no bubble; the call sends it again whole.
  signal?.addEventListener("abort", () => pending.remove(), { once: true });
  if (!voice) boxSent(); // a call leaves the box alone
  const unsent = keepUnsent(message, files);
  const replied = await awakeWhile(() => mainLane.run(() => reply(message, files, voice, conn, pending, unsent, signal)));
  // Once this reply is no longer on its way, so the save can pull first. A call saves once the reply has been spoken; a
  // hung-up one never speaks it.
  if (replied !== null && (!voice || !hangUp)) saveToGitHub();
  if (demoOn() && !Demo.demoLeft()) showDemoEnd();
  return replied;
}

/** Keeps the screen on from send until the reply is back (or fails), so the phone doesn't sleep while waiting. */
export async function awakeWhile<R>(work: () => Promise<R>): Promise<R> {
  const done = new AbortController();
  Voice.keepAwake(done.signal);
  try {
    return await work();
  } finally {
    done.abort();
  }
}

/** The welcome back's settings for this message: the gap setting, when the last message went out, and last time's wildcard. */
async function welcomeOptions() {
  const gapHours = config.get<number>("welcome-hours");
  if (!gapHours) return undefined;
  await packetsLoaded; // the last message's time is in the saved packets, and in last-sent since side threads count too
  return welcomeFor(gapHours, lastSentAt(localStorage, packets), localStorage.getItem("beep:welcome-wildcard"));
}

async function reply(message: string, files: Attachment[], voice: boolean, conn: ReturnType<typeof connection>, pending: HTMLElement, unsent: string, signal?: AbortSignal): Promise<string | null> {
  await logOpened;
  if (signal?.aborted) return dropUnsent(unsent), null;
  if (mainLane.state.failed) {
    pending.remove();
    putBack(input, message);
    mainFiles.restore([...mainFiles.files, ...files]);
    inBox.set(unsent, undefined);
    sync();
    return null;
  }
  // A reply that just landed goes above this message, which waited below it.
  log.append(pending);
  showTyping(true);
  // A call has its own way to cancel: talking.
  const stop = new AbortController();
  if (!signal) stopReply = () => stop.abort(STOPPED);
  sync();
  // Tool calls show live under the typing bubble, counting up as each starts, and what it says between them shows
  // above as bubbles; the header just says typing.
  const live = liveTurn(log.querySelector<HTMLElement>(".typing-row")!);
  try {
    const onStep = (steps: readonly Step[]) => {
      const pinned = log.scrollHeight - log.scrollTop - log.clientHeight < 40;
      live.update(steps);
      if (pinned) log.scrollTop = log.scrollHeight;
    };
    const model = conn.model;
    const today = dayLabel(new Date());
    await jobsLoaded;
    await offersLoaded;
    // The last reply's calls and any plan it left waiting, so "continue" picks up instead of starting over.
    const lastAsked = chatLog.findLast((t) => t.role === "user");
    const before = lastAsked ? packets[lastAsked.id] : undefined;
    const result = await sendTurn(chatLog, message, {
      ...conn, store, voice, rawTurns: rawTurns(), onStep, embed: await embedder(), review: config.get("review") === true,
      lastCalls: before?.log, lastTask: before?.task,
      permissions: perms, approve: approver(() => log, signal ?? stop.signal), spend,
      extraSessions: T.threadSessions(threads), note: T.threadsNote(threads, today),
      attachments: files, mutedRules, notes: packetNotes(), memory: memoryOn(), offers, signal: signal ?? stop.signal, settings: config, hooks, saveHooks, jobs, approveJob,
      topicMarks, topicSettings: topicTimes(), welcome: await welcomeOptions(),
    });
    saveJobs(); // The results it carried are marked seen now.
    // So the next welcome back brings a different older thread, or the same one again after one without.
    rememberWildcard(localStorage, result.welcome);
    localStorage.setItem("beep:last-sent", String(Date.now()));
    const id = result.message.id;
    if (files.length) await keepFiles(result.message, files);
    // Whole tool records go to IndexedDB (and from there to GitHub); this browser's packets keep trimmed copies.
    if (result.steps.length) await Files.saveSteps(id, result.steps).catch(() => {});
    if (result.prefetch.length) await Files.saveSteps(`${id}:prefetch`, result.prefetch).catch(() => {});
    packets[id] = packetRecord(result, model);
    void saveChat().then((kept) => kept && dropUnsent(unsent));
    saveOffers(); // Caught up to the message by the turn; the next refresh reads the message and reply.
    void lookBackNow();
    pending.remove();
    live.remove();
    showTyping(false);
    refreshLoops();
    addTurn(result.message, false);
    addTurn(result.reply, true);
    placeJobs();
    saveJobs();
    log.scrollTop = log.scrollHeight;
    if (app.classList.contains("side-open")) renderSidebar();
    // A call reads the reply aloud, not what was said between tool calls.
    return replyText(result.answer, result.steps);
  } catch (err) {
    pending.remove();
    live.remove();
    showTyping(false);
    placeJobs();
    if (signal?.aborted) return dropUnsent(unsent), null;
    inBox.set(unsent, undefined); // Not dropped: a page being closed or reloaded lands here too, its request cut off.
    // Put the message and its files back so nothing is lost.
    mainLane.state.failed = true;
    putBack(input, message);
    mainFiles.restore([...mainFiles.files, ...files]);
    if (!stop.signal.aborted) setStatus(sendError(err)); // stopped: the message back in the box says it
    return null;
  } finally {
    stopReply = undefined;
    sync();
  }
}
const mainFiles = attacher(input, $<HTMLInputElement>("files"), $("tray"), () => sync(), setStatus);

// The composers float over their logs; the logs' bottom padding follows their height.
for (const f of document.querySelectorAll<HTMLElement>(".composer"))
  new ResizeObserver(() => f.parentElement!.style.setProperty("--composer-h", `${f.offsetHeight}px`)).observe(f);
// A down arrow over each composer whenever its log is scrolled up from the newest message.
for (const f of document.querySelectorAll<HTMLElement>(".composer")) {
  const box = f.parentElement!.querySelector<HTMLElement>(".log")!;
  const down = Object.assign(document.createElement("button"), { type: "button", className: "to-bottom", hidden: true });
  down.setAttribute("aria-label", "Scroll to the latest message");
  down.innerHTML = '<svg viewBox="0 0 24 24"><path d="M12 5v14M6 13l6 6 6-6" /></svg>';
  down.addEventListener("click", () => box.scrollTo({ top: box.scrollHeight, behavior: "smooth" }));
  const check = () => (down.hidden = box.scrollHeight - box.scrollTop - box.clientHeight < 80);
  // Rotating the phone (or the toolbar or keyboard changing the height) reflows the log, and the browser keeps the old
  // scrollTop, which lands far above the newest message. Remember whether the log was at the bottom before the size
  // changed, and put it back there after. Scroll events fired by the resize itself don't count as the person scrolling.
  let atEnd = true;
  let size = `${box.clientWidth}x${box.clientHeight}`;
  box.addEventListener("scroll", () => {
    if (`${box.clientWidth}x${box.clientHeight}` === size) atEnd = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
    check();
  }, { passive: true });
  const pin = () => {
    size = `${box.clientWidth}x${box.clientHeight}`;
    if (!atEnd) return;
    box.scrollTop = box.scrollHeight;
    requestAnimationFrame(() => (box.scrollTop = box.scrollHeight)); // Safari settles the layout a frame later
  };
  new ResizeObserver(pin).observe(box);
  visualViewport?.addEventListener("resize", pin);
  new MutationObserver(check).observe(box, { childList: true, subtree: true, characterData: true });
  f.prepend(down);
}
