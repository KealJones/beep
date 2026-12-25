// Save to GitHub: pulls what other devices saved, then sends whatever is new here (github.ts has the calls).

import type { Step } from "./chat.ts";
import * as Files from "./files.ts";
import type * as T from "./threads.ts";
import * as GH from "./github.ts";
import * as Store from "./store.ts";
import * as R from "./remembered.ts";
import { FILE as SETTINGS_FILE } from "./settings.ts";
import { chatLog, config, demoOn, ghEnv, hooks, jobs, jobsLoaded, jobsReady, loadFirst, logReady, lookBack, noteMarks, offers, offersLoaded, offersReady, packets, packetsLoaded, refreshLoops, replying, saveChat, saveLookBack, saveMarks, saveOffers, setLoopsFor, setOffers, threads, unsavedFiles } from "./state.ts";
import { setStatus } from "./ui/dom.ts";
import { renderLog } from "./ui/transcript.ts";
import { renderSidebar } from "./ui/sidebar.ts";
import { renderGitHub } from "./ui/github.ts";

export let ghSaved: Date | null = null;

// One sync at a time; each one sends whatever is new by then.
// Waits for the saved packets, so a startup pull or sync never works from a half-loaded set.
let ghQueue: Promise<unknown> = Promise.all([packetsLoaded, jobsLoaded, offersLoaded]); // which wait for the log
/** Threads with each turn's whole tool records in place of the trimmed copies they keep here. */
async function withFullSteps(list: T.Thread[]): Promise<T.Thread[]> {
  return Promise.all(
    list.map(async (t) => {
      if (!t.steps) return t;
      const steps: Record<string, Step[]> = {};
      for (const [id, s] of Object.entries(t.steps)) {
        const turn = t.turns.find((x) => x.id === id);
        steps[id] = (await loadFirst(Files.loadSteps, turn ? Store.storeKeys(turn) : [id])) ?? s;
      }
      return { ...t, steps };
    }),
  );
}

export function saveToGitHub(loud = false) {
  if (demoOn() || !GH.signedIn(ghEnv) || !GH.savedRepo(ghEnv)) return;
  if (loud) renderGitHub("Saving…");
  ghQueue = ghQueue.then(async () => {
    // Without the saved chat, a sync would file today with only the new turns and count the rest as pulled.
    if (!logReady) return loud && renderGitHub("Not saved: this browser's saved chat isn't open.");
    try {
      const sending = { ...unsavedFiles };
      // Side threads go up whole as one file whenever they've changed since the last save.
      // Changes are spotted on the trimmed copy kept here; what goes up carries the whole tool records.
      const threadsJson = JSON.stringify(threads, null, 2);
      const hooksJson = JSON.stringify(hooks, null, 2);
      if (hooksJson !== (localStorage.getItem("beep:hooks-saved") ?? "[]")) sending["hooks.json"] = Files.toBase64(new TextEncoder().encode(hooksJson + "\n"));
      if (threads.length && threadsJson !== localStorage.getItem("beep:threads-saved")) sending["threads.json"] = Files.toBase64(new TextEncoder().encode(JSON.stringify(await withFullSteps(threads), null, 2) + "\n"));
      // Background jobs' records go up the same way, whole, as one file.
      const jobsJson = JSON.stringify(jobs.list, null, 2);
      const jobsMark = hash(jobsJson); // A hash, not the list: localStorage has no room for a second copy.
      if (jobsReady && jobs.list.length && jobsMark !== localStorage.getItem("beep:jobs-saved")) sending["jobs.json"] = Files.toBase64(new TextEncoder().encode(jobsJson + "\n"));
      // Turns and settings saved from another browser come in first, so this save never writes over them. Note marks merge too.
      const marksBefore = JSON.stringify(noteMarks);
      const pulling = !replying();
      let theirOffers: unknown;
      const lookBackBefore = JSON.stringify(lookBack);
      const pulled = pulling && (await GH.pull(ghEnv, chatLog, packets, () => !replying(), (k, s) => void Files.saveSteps(k, s).catch(() => {}), { [R.MARKS_FILE]: (json) => R.mergeMarks(noteMarks, json as R.NoteMarks), [Store.OFFERS_FILE]: (json) => (theirOffers = json), [R.LOOK_BACK_FILE]: (json) => R.mergeLookBack(lookBack, json), [SETTINGS_FILE]: (json) => void config.merge(json) }));
      const lookBackJson = JSON.stringify(lookBack);
      if (lookBackJson !== lookBackBefore) saveLookBack();
      // Up whole when it changed, after a pull merged in another device's, like the note marks.
      const lookBackOut = pulling && lookBack.done.length && lookBackJson !== localStorage.getItem("beep:look-back-saved");
      if (lookBackOut) sending[R.LOOK_BACK_FILE] = Files.toBase64(new TextEncoder().encode(JSON.stringify(lookBack, null, 2) + "\n"));
      // Another device's taps on offers come in as events, replayed on a rebuild from the merged log.
      if (theirOffers !== undefined && offersReady) {
        const merged = Store.mergeOffers(offers, theirOffers, chatLog);
        if (merged !== offers) setOffers(merged), saveOffers(), setLoopsFor("");
      }
      // Marks another device saved under old "<day>#<index>" keys move to turn IDs.
      R.rekeyMarks(chatLog, noteMarks);
      const marksJson = JSON.stringify(noteMarks);
      if (marksJson !== marksBefore) saveMarks();
      if (pulled || marksJson !== marksBefore) {
        saveChat();
        renderLog();
        renderSidebar();
      }
      // The marks go up whole once they've changed, and only after a pull merged in another device's; a skipped pull
      // leaves them for the next save.
      const marksOut = R.marksUpload(noteMarks, localStorage.getItem("beep:note-marks-saved"), pulling);
      if (marksOut) sending[R.MARKS_FILE] = Files.toBase64(new TextEncoder().encode(JSON.stringify(noteMarks, null, 2) + "\n"));
      const settingsJson = pulling ? config.outgoing() : undefined; // else it would write over another device's newer ones
      if (settingsJson) sending[SETTINGS_FILE] = Files.toBase64(new TextEncoder().encode(settingsJson));
      // The offers ledger goes up whole when it changed, after a pull merged in the repo's, like the note marks.
      refreshLoops();
      const offersJson = JSON.stringify(offers, null, 2);
      const offersMark = hash(offersJson);
      if (offersReady && pulling && offersMark !== localStorage.getItem("beep:offers-saved")) sending[Store.OFFERS_FILE] = Files.toBase64(new TextEncoder().encode(offersJson + "\n"));
      const full: Record<string, Step[]> = {};
      for (const t of GH.unsyncedTurns(ghEnv, chatLog)) {
        for (const suffix of ["", ":prefetch"]) {
          const steps = await loadFirst(Files.loadSteps, Store.storeKeys(t).map((k) => k + suffix));
          if (steps) full[t.id + suffix] = steps;
        }
      }
      await GH.sync(ghEnv, chatLog, packets, new Date(), sending, full);
      for (const k of Object.keys(sending)) delete unsavedFiles[k];
      if (sending["threads.json"]) localStorage.setItem("beep:threads-saved", threadsJson);
      if (settingsJson) config.sent(settingsJson);
      if (marksOut) localStorage.setItem("beep:note-marks-saved", marksOut);
      if (lookBackOut) localStorage.setItem("beep:look-back-saved", lookBackJson);
      if (sending["hooks.json"]) localStorage.setItem("beep:hooks-saved", hooksJson);
      if (sending["jobs.json"]) localStorage.setItem("beep:jobs-saved", jobsMark);
      if (sending[Store.OFFERS_FILE]) localStorage.setItem("beep:offers-saved", offersMark);
      ghSaved = new Date();
      renderGitHub();
    } catch (err) {
      const msg = `Couldn't save to GitHub: ${err instanceof Error ? err.message : String(err)}`;
      renderGitHub(msg);
      setStatus(msg);
    }
  });
}

/** A short fingerprint of a text (FNV-1a), to tell whether it changed since the last save. */
const hash = (text: string) => {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
  return (h >>> 0).toString(36) + text.length.toString(36);
};
