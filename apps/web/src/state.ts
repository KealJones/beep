// What the page keeps: the settings, the chat and everything made from it, how each is loaded and saved, and the
// messages still waiting for a reply. Of ui/ it imports only dom.ts, so every other file there can use it while loading.

import { dayOf, mergeTurns, loopStates, rebuildLedger, sessionsOf, tapsOf, turnKeys, updateLedger, importHooks, isHook, isQuoted, Jobs, RULE_CUE, type Ledger, type LogTurn, type LoopState, type TopicMark, type TurnRef, type Hook, type Job } from "@beep/core";
import type { Attachment } from "./chat.ts";
import * as Demo from "./demo.ts";
import * as Files from "./files.ts";
import type * as P from "./permissions.ts";
import * as T from "./threads.ts";
import * as GH from "./github.ts";
import * as Store from "./store.ts";
import * as Outbox from "./outbox.ts";
import * as R from "./remembered.ts";
import { rekeyTopicMarks } from "./topics.ts";
import * as Sounds from "./sounds.ts";
import { permissionsOf, Settings, SETTINGS } from "./settings.ts";
import { openVault, secretKey } from "./vault.ts";
import { $, app, setStatus, settings } from "./ui/dom.ts";

/** Per user turn: the packet it went with, the model, and the tools the answer used. */
type Packets = GH.Packets;

// Every setting, synced or this device only (settings.ts). Values older versions kept under their own keys move in once.
// The API key and GitHub sign-in are kept encrypted (vault.ts). A PR preview shares this storage with the live app, which
// may not know the encryption yet, so a preview only opens what's already encrypted. A browser that hangs doesn't hold the page.
const late = new AbortController();
export const vault = await Promise.race([
  openVault(localStorage, [GH.AUTH_KEY, ...SETTINGS.filter((d) => d.kind === "secret").map((d) => secretKey(d.name))], !location.pathname.includes("/pr-preview/"), late.signal),
  new Promise<undefined>((ok) => setTimeout(() => (late.abort(), ok(undefined)), 3000)),
]);
export const store = vault ?? localStorage;
addEventListener("storage", (e) => void vault?.reload(e.key));
export const config = new Settings(localStorage, undefined, vault);
Sounds.setLevel(() => Number(config.get("sounds")));
/** When topics go quiet and get archived (core's topicTree), from the settings. */
export const topicTimes = () => ({ quietDays: config.get<number>("topic-quiet"), archiveDays: config.get<number>("topic-archive") });

// Threads stay in localStorage (it caps out around 5 MB); the turn log and packets live in IndexedDB (see openLog and loadPackets).
export const load = <T>(key: string, fallback: T): T => {
  try {
    return JSON.parse(localStorage.getItem(key) ?? "null") ?? fallback;
  } catch {
    return fallback;
  }
};
/** Changes when an import or Delete everything replaces the chat; a tab still holding the old one reloads instead of saving it back. */
const REPLACED_KEY = "beep:chat-replaced";
let chatVersion = localStorage.getItem(REPLACED_KEY);
const reloadIfReplaced = () => localStorage.getItem(REPLACED_KEY) !== chatVersion && !replacing && (location.reload(), true);
let replacing = false;
addEventListener("storage", (e) => e.key === REPLACED_KEY && reloadIfReplaced());
/**
 * The parts of the page this file redraws when saved data comes in or is replaced. main.ts fills them in: importing them
 * would load ui/ files before this one is ready for them.
 */
let screens: Record<"renderLog" | "renderSidebar" | "placeJobs" | "renderJobs" | "closeThread", () => void> & { jobChanged: (job: Job) => void };
export const setScreens = (to: typeof screens) => void (screens = to);
/** Saves the chat along with whatever another open tab saved since, which then shows here too. Resolves to whether it's all kept. */
export const saveChat = async (): Promise<boolean> => {
  if (reloadIfReplaced()) return false;
  const gone = GH.skipped({ store: localStorage });
  const version = chatVersion;
  let kept = logReady;
  let news = false;
  try {
    news = T.mergeThreads(threads, T.asThreads(load("beep:threads", [])));
    localStorage.setItem("beep:threads", JSON.stringify(threads));
  } catch {
    kept = false;
    setStatus("Couldn't save to this browser's storage. Export your chat so nothing is lost.");
  }
  await Promise.all([
    // The log goes to IndexedDB once the saved one is open, so an early save can't write over it.
    logReady && Files.logDb.save(chatLog, gone).then((all) => {
      // Never under a running reply; the save after it brings them in.
      if (replying() || replacing || version !== chatVersion || (all.length === chatLog.length && all.every((t, i) => t.id === chatLog[i]!.id))) return;
      const deleted = GH.skipped({ store: localStorage });
      chatLog.splice(0, chatLog.length, ...chatLog.filter((t) => !deleted.has(t.id)));
      mergeTurns(chatLog, all.filter((t) => !deleted.has(t.id)));
      news = true;
    }).catch(() => {
      kept = false;
      setStatus("Couldn't save the chat to this browser's storage. Export your chat so nothing is lost.");
    }),
    // Packets go to IndexedDB, and only once the saved ones are in, so an early save can't write over them.
    packetsReady && Files.savePackets(packets, gone).then(
      (all) => {
        if (!replacing && version === chatVersion) for (const [k, p] of Object.entries(all)) packets[k] ??= p;
        localStorage.removeItem("beep:packets");
      },
      () => setStatus("Couldn't save packets to this browser's storage. Export your chat so nothing is lost."),
    ),
  ]);
  if (news) {
    screens.renderLog();
    if (app.classList.contains("side-open")) screens.renderSidebar();
  }
  return kept;
};
let packetsReady = false;
export let logReady = false;
export const setLogReady = (to: boolean) => void (logReady = to);

/** Every turn of the main chat, oldest first (docs/architecture.md, "The turn log format"). Filled once IndexedDB answers. */
export const chatLog: LogTurn[] = [];
export const threads: T.Thread[] = load("beep:threads", []);
/** Opens the log, moving older history into it (old per-day history, even one an old tab wrote after the move). Sends wait for it. */
export const logOpened = Store.openLog(Files.logDb, localStorage).then(({ log, ready, error }) => {
  chatLog.push(...log);
  logReady = ready;
  if (!ready) return warnUnsaved(error ?? "");
  if (error) setStatus(error);
  // Side threads saved before the turn log point at old keys and have turns without IDs. Note taps move to IDs too.
  Store.migrateThreads(chatLog, threads);
  R.rekeyMarks(chatLog, noteMarks);
  saveMarks();
  // Topic marks saved with a session and its length move to the turn they stood at.
  rekeyTopicMarks(sessionsOf(chatLog), topicMarks);
  localStorage.setItem("beep:topic-marks", JSON.stringify(topicMarks));
}).catch((e) => warnUnsaved(`Couldn't open the chat: ${e instanceof Error ? e.message : e}`));
/** Stays up while the saved chat isn't open: nothing sent is kept, and the status line clears on the next send. */
function warnUnsaved(why: string) {
  $("unsaved-why").textContent = why;
  $("unsaved").hidden = false;
}
$("unsaved-reload").addEventListener("click", () => location.reload());
// Packets from before they moved to IndexedDB come from localStorage once; loadPackets merges them in and clears it.
export const packets: Packets = load("beep:packets", {});
export const packetsLoaded = logOpened
  .then(() => Files.loadPackets<Packets>())
  .then((saved) => {
    // What this page already has (old localStorage packets, a pull, a reply) is newer than what was saved.
    for (const [k, v] of Object.entries(saved ?? {})) packets[k] ??= v;
    // Packets saved under old "<day>#<index>" keys move to their turn IDs.
    Store.rekey(chatLog, packets);
  })
  .catch(() => setStatus("Couldn't read packets from this browser's storage; older packets may not show."))
  .finally(() => {
    packetsReady = true;
    saveChat();
    screens.renderLog();
  });
// Background jobs: core's Jobs registry, its records in IndexedDB. Sends wait for the load, so no job starts before the
// saved ones are in. A failed load never saves over the stored records: this page's jobs still run, but aren't saved or
// synced, and ids carry on from the last one this browser gave out.
export const jobs = new Jobs([], (job) => screens.jobChanged(job));
jobs.lastId = Number(localStorage.getItem("beep:job-id")) || 0;
export let jobsReady = false;
export const jobsLoaded = logOpened
  .then(() => Files.loadJobs<Job[]>())
  .then(
    (saved) => {
      jobs.adopt(saved ?? []);
      // Records placed after a message under its old "<day>#<index>" key move to its turn ID.
      const ids = Store.legacyIds(chatLog);
      for (const j of jobs.list) if (j.after) j.after = ids.get(j.after) ?? j.after;
      jobsReady = true;
    },
    () => setStatus("Couldn't read background jobs from this browser's storage. New ones still run, but aren't saved until a reload can read the old ones."),
  )
  .finally(() => {
    saveJobs();
    screens.placeJobs(); // Jobs a reload cut off get their record now.
    screens.renderJobs();
    screens.renderLog();
  });
export function saveJobs() {
  if (jobsReady) Files.saveJobs(jobs.list).catch(() => setStatus("Couldn't save background jobs to this browser's storage."));
}
/** The permissions the settings add up to; kept in step with them, in place, so a turn already running sees a change. */
export const perms: P.Permissions = permissionsOf(config);
/** Undone standing rules, kept in step with the muted-rules setting in place. */
export const mutedRules: string[] = [...config.get<string[]>("muted-rules")];
export const saveMuted = () => config.set("muted-rules", [...mutedRules]);
/** Remembered notes the user removed (or put back); synced to GitHub beside the chat (remembered.ts). */
export const noteMarks: R.NoteMarks = load("beep:note-marks", {});
export const saveMarks = () => localStorage.setItem("beep:note-marks", JSON.stringify(noteMarks));
/** What the look-back read and saved (core's lookback.ts); synced to GitHub beside the chat. */
export const lookBack: R.LookBack = R.mergeLookBack({ done: [], notes: [] }, load("beep:look-back", {}));
export const saveLookBack = () => localStorage.setItem("beep:look-back", JSON.stringify(lookBack));
/** The look-back's notes, without those from a chat deleted here (a pull may bring them back with another device's). */
const lookBackKept = () => {
  const gone = GH.skipped({ store: localStorage });
  return R.lookBackSaved(lookBack, noteMarks).filter((n) => !gone.has(n.from.sessionId));
};
/** The remembered notes the packet gets: the main chat's, the side threads' and the look-back's, minus the removed ones. */
export const keptNotes = () => [...R.rememberedNotes(chatLog, packets, threads, noteMarks), ...lookBackKept()];
/** Settings → Memory. Off: nothing new is saved and the packet gets only the standing rules. */
export const memoryOn = () => config.get("memory") !== false;
export const packetNotes = () => (memoryOn() ? keptNotes() : keptNotes().filter((n) => n.cue === RULE_CUE));
/**
 * The offers ledger (core's loops.ts): every offer and what happened to it, taps included. In IndexedDB next to the log,
 * and in the GitHub repo as offers.json. Read from the log until the saved one is in; a failed load never saves over it.
 */
export let offers: Ledger = rebuildLedger([]);
export const setOffers = (to: Ledger) => void (offers = to);
export let offersReady = false;
export const offersLoaded = logOpened
  .then(() => Store.openOffers(Files.offersDb, chatLog, localStorage))
  .then(({ ledger, ready, error }) => {
    offers = ledger;
    offersReady = ready;
    if (error) setStatus(error);
  })
  .finally(() => screens.renderLog());
export const saveOffers = () => {
  if (offersReady) Files.offersDb.save(offers).catch(() => setStatus("Couldn't save your offers to this browser's storage."));
};
/** Every offer's state (side threads aren't part of it), for the sidebar and the chips under replies. */
export let loopState: LoopState[] = [];
/** The turn ID of a loop's TurnRef, in the sessions loopState was walked on. */
export let loopTurn: (ref: TurnRef) => string = () => "";
let loopsFor = "";
export const setLoopsFor = (to: string) => void (loopsFor = to);
/** Catches the ledger up (only the turns it hasn't read) and rereads it when the chat or the taps changed since the last time. */
export const refreshLoops = () => {
  const key = `${chatLog.length}|${chatLog.at(-1)?.id}|${offers.seen?.turn}|${offers.offers.reduce((n, o) => n + o.events.length, 0)}`;
  if (key === loopsFor) return;
  const sessions = sessionsOf(chatLog);
  const before = offers.seen?.turn;
  updateLedger(offers, sessions);
  if (offers.seen?.turn !== before) saveOffers();
  loopState = loopStates(offers, sessions);
  loopTurn = turnKeys(sessions);
  loopsFor = key;
};
// shortcut: topics marked done or reopened in the sidebar live in this browser only.
export let topicMarks: TopicMark[] = load("beep:topic-marks", []);
export const setTopicMarks = (to: TopicMark[]) => void (topicMarks = to);
/** Hooks made from the user's rules (add_hook), kept with the chat: here, in the export, and in the GitHub repo as hooks.json. */
export const hooks: Hook[] = load<unknown[]>("beep:hooks", []).filter(isHook);
export const saveHooks = () => localStorage.setItem("beep:hooks", JSON.stringify(hooks));
/** Attached files not in the GitHub repo yet, path → base64. shortcut: kept for this page only; a reload before a save leaves them out of the repo (they stay in this browser). */
export const unsavedFiles: Record<string, string> = {};
/** The first of `keys` IndexedDB has something under: a turn's things sit under its ID, or its old key from before the turn log. */
export async function loadFirst<T>(load: (key: string) => Promise<T | undefined>, keys: string[]): Promise<T | undefined> {
  for (const k of keys) {
    const found = await load(k).catch(() => undefined);
    if (found) return found;
  }
  return undefined;
}
export const demoOn = () => !!Demo.DEMO_URL && localStorage.getItem(Demo.DEMO_KEY) === "1";

export const ghEnv: GH.Env = { store };

/** Takes turns out of this browser's chat for good, and keeps a pull from bringing them back. */
export function forget(turns: LogTurn[]) {
  const gone = new Set(turns.map((t) => t.id));
  // What the look-back wrote about a stretch with a deleted turn goes too, except rules still said in what's left. Marked
  // as removed as well, so a pull doesn't bring it back.
  for (const s of sessionsOf(chatLog).filter((s) => s.turns.some((t) => gone.has(t.id!)))) {
    const left = s.turns.filter((t) => t.role === "user" && !gone.has(t.id!));
    for (const n of R.lookBackSaved(lookBack)) {
      if (n.from.sessionId !== s.id || (n.cue === RULE_CUE && left.some((t) => isQuoted(n.value, t.content)))) continue;
      noteMarks[n.key] = { removed: true, at: Date.now() };
      lookBack.notes.splice(lookBack.notes.findIndex((x) => x.from.sessionId === s.id && x.topic === n.topic && x.value === n.value), 1);
    }
  }
  saveMarks();
  saveLookBack();
  // Old-format repo files are skipped by their day, as before the turn log.
  GH.skipTurns(ghEnv, [...gone, ...turns.filter((t) => t.legacy).map(dayOf)]);
  chatLog.splice(0, chatLog.length, ...chatLog.filter((t) => !gone.has(t.id)));
  for (const t of turns) delete packets[t.id];
  void Files.forgetTurns([...gone]).catch(() => {});
  // Offers made in those turns go too; the user's taps on the rest are replayed.
  offers = rebuildLedger(chatLog, tapsOf(offers));
  saveOffers();
}

/** Says so and returns true while a reply is on its way: it would write itself back into a chat being deleted or replaced. */
export const busy = () => {
  if (!replying() && !threadLane.state.waiting) return false;
  settings.close(); // the line is behind it
  setStatus("Wait for the reply to finish, then try again.", true);
  return true;
};
const refill = <X,>(list: X[], items: readonly X[]) => void list.splice(0, list.length, ...items);
const entriesOf = (v: unknown) => (v && typeof v === "object" ? Object.entries(v) : []);
/**
 * Everything the chat is made of besides its log: what Export writes, Import replaces and Delete everything empties. `set`
 * takes imported data (checked), or undefined to empty it; the new log is already in place. Something new that
 * remembers the chat goes here.
 */
export const chatParts: Record<string, { get: () => unknown; set: (v: unknown) => void }> = {
  packets: {
    get: () => packets,
    set: (v) => {
      for (const k of Object.keys(packets)) delete packets[k];
      const list = (x: unknown) => x === undefined || Array.isArray(x);
      for (const [k, p] of entriesOf(v)) if (typeof p?.text === "string" && list(p.steps) && list(p.prefetch) && list(p.calls) && list(p.log)) packets[k] = p;
      Store.rekey(chatLog, packets);
    },
  },
  noteMarks: {
    get: () => noteMarks,
    set: (v) => {
      for (const k of Object.keys(noteMarks)) delete noteMarks[k];
      R.mergeMarks(noteMarks, (v ?? {}) as R.NoteMarks);
      R.rekeyMarks(chatLog, noteMarks);
      saveMarks();
    },
  },
  // Turned off, whatever the file says; the user turns each one on.
  hooks: { get: () => hooks, set: (v) => (refill(hooks, importHooks(v, sessionsOf(chatLog))), saveHooks()) },
  threads: {
    get: () => threads,
    set: (v) => {
      screens.closeThread();
      refill(threads, T.asThreads(v));
      Store.migrateThreads(chatLog, threads);
      localStorage.setItem("beep:threads", JSON.stringify(threads));
    },
  },
  lookBack: { get: () => lookBack, set: (v) => (refill(lookBack.done, []), refill(lookBack.notes, []), R.mergeLookBack(lookBack, v), saveLookBack()) },
  topicMarks: {
    get: () => topicMarks,
    set: (v) => {
      topicMarks = (Array.isArray(v) ? v : []).filter((m) => typeof m?.topic === "string" && typeof m.done === "boolean" && typeof m.at === "number");
      localStorage.setItem("beep:topic-marks", JSON.stringify(topicMarks));
    },
  },
  offers: { get: () => offers, set: (v) => ((offers = Store.mergeOffers(rebuildLedger(chatLog), v, chatLog)), (loopsFor = ""), saveOffers()) },
  jobs: {
    get: () => jobs.list,
    set: (v) => {
      jobs.clear();
      jobs.adopt((Array.isArray(v) ? v : []).filter((j) => typeof j?.id === "string" && typeof j.command === "string" && typeof j.status === "string" && typeof j.started === "number"));
      saveJobs();
      screens.renderJobs();
    },
  },
};
/** Puts a chat in place of this one, in every open tab. */
export async function replaceChat(turns: LogTurn[], data: Record<string, unknown>) {
  replacing = true;
  try {
    const old = chatLog.map((t) => t.id);
    refill(chatLog, turns);
    for (const [name, part] of Object.entries(chatParts)) part.set(data[name]);
    for (const k of Object.keys(unsavedFiles)) delete unsavedFiles[k];
    // From here another tab's save is refused, and the mark below makes it reload.
    await Files.replaceChat(chatLog, packets);
    localStorage.setItem(REPLACED_KEY, (chatVersion = crypto.randomUUID()));
    const kept = new Set(chatLog.map((t) => t.id));
    void Files.forgetTurns(old.filter((id) => !kept.has(id))).catch(() => {});
  } finally {
    replacing = false;
  }
  settings.close();
  screens.renderLog();
  screens.renderSidebar();
}

/**
 * Sends run one after another, so the box never blocks: a message sent during a reply shows right away and goes out
 * when the reply before it is done. If one fails, the ones queued behind it come back to the box instead of going out
 * without it.
 */
function lane() {
  let tail: Promise<unknown> = Promise.resolve();
  const state = { waiting: 0, failed: false };
  const run = <T>(job: () => Promise<T>): Promise<T> => {
    state.waiting++;
    const done = tail.then(job).finally(() => {
      if (!--state.waiting) state.failed = false;
    });
    tail = done.catch(() => {});
    return done;
  };
  return { run, state };
}
export const mainLane = lane();
export const threadLane = lane();
/** A reply is on its way or queued, so a pull must not change the chat under it. */
export const replying = () => mainLane.state.waiting > 0;

// A sent message waits in the outbox until its reply is saved, so closing the page mid-reply doesn't lose it.
export const TAB = crypto.randomUUID();
/** Held while this tab is open, so the others can tell its waiting messages from a closed tab's. */
void navigator.locks?.request(`beep-tab:${TAB}`, () => new Promise(() => {}));
/** What was back in a box is going out from it (or was cleared on purpose). */
export const boxSent = (parent?: string) => {
  for (const [id, of] of inBox) if (of === parent) inBox.delete(id), dropUnsent(id);
};
/** Messages back in a box, unanswered, by outbox ID → their thread's parent. Kept until the next send, so another reload can't lose them. */
export const inBox = new Map<string, string | undefined>();
export function keepUnsent(text: string, files: Attachment[], parent?: string): string {
  const id = crypto.randomUUID();
  Outbox.add(localStorage, { id, text, tab: TAB, ...(parent && { parent }) });
  if (files.length) void Files.saveFiles(Outbox.filesKey(id), files).catch(() => {});
  return id;
}
export function dropUnsent(id: string) {
  Outbox.drop(localStorage, id);
  void Files.forgetTurns([Outbox.filesKey(id)]).catch(() => {});
}
