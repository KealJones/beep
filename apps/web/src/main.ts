// The page: a texting-style chat, a settings dialog, and a sidebar for topics and your data.

import { byDay, compareCost, dayOf, mergeTurns, MINUTE, priceOf, searchResults, loopStates, rebuildLedger, sessionsOf, tapOffer, tapsOf, topicTree, turnKeys, updateLedger, type CostTurn, type Ledger, type LogTurn, type LoopState, type TopicArea, type TopicMark, type TopicThread, type TurnRef } from "@beep/core";
import { ATTACHED, dayLabel, lookBackSession, packetRecord, PROFILE, replyText, rounds, sendTurn, STOPPED, type Ask, type Attachment, type Step } from "./chat.ts";
import { presetById, PRESETS, profileOf, providerOf } from "./presets.ts";
import * as Demo from "./demo.ts";
import { downloadInWorker, hasWebGPU, localFile, localStatus, NO_WEBGPU, sizeOf } from "./local.ts";
import * as Files from "./files.ts";
import * as P from "./permissions.ts";
import * as T from "./threads.ts";
import { extractRules, importHooks, isHook, isQuoted, jobHeadline, Jobs, removeHook, saidIn, type Hook, type Job } from "@beep/core";
import * as Voice from "./voice.ts";
import * as GH from "./github.ts";
import * as Store from "./store.ts";
import * as Outbox from "./outbox.ts";
import * as R from "./remembered.ts";
import { clearFiles, downloadBlob, FILES_KEY, homeFiles, previewHtml, replaceHome, seedRepo, warmShell } from "./tools.ts";
import { previewsIn, previewTarget } from "./preview.ts";
import { downloadsIn } from "./download.ts";
import { badge, cleanTopics, dayName, digHits, lastSentAt, markThread, rekeyTopicMarks, rememberWildcard, threadPage, visibleTopics, welcomeFor } from "./topics.ts";
import { loadEmbedder } from "./embedder.ts";
import * as Sounds from "./sounds.ts";
import { quoter } from "./quote-ui.ts";
import { settingRow } from "./settings-ui.ts";
import { FILE as SETTINGS_FILE, PERMISSION_SETTINGS, permissionsOf, providerSetting, Settings, SETTINGS } from "./settings.ts";
import { renderMarkdown } from "./markdown.ts";
import { embedModelOf, GIST_CUE, PROFILES, RULE_CUE, SESSION_GAP, sessionsToLookBack, type Embed } from "@beep/core";
import * as Telemetry from "./telemetry.ts";
import { openVault, secretKey } from "./vault.ts";

// Anonymous crash and usage reports (Settings → Privacy): uncaught errors, and a tab that died mid-work last time.
Telemetry.install();

// Real Node (StackBlitz's WebContainer) is gone: unregister its isolation worker for anyone who had it on, reloading
// if it still controlled this page, so the page stops being cross-origin isolated.
void navigator.serviceWorker?.getRegistrations().then(async (regs) => {
  const old = regs.filter((r) => [r.active, r.waiting, r.installing].some((w) => w?.scriptURL.includes("/coi-sw.js")));
  for (const r of old) await r.unregister();
  for (const k of ["beep:real-node", "beep:real-node-coep"]) localStorage.removeItem(k);
  if (old.length && navigator.serviceWorker.controller?.scriptURL.includes("/coi-sw.js")) location.reload();
}).catch(() => {});

// The evals' embedding veto runs here too. Loading starts now; a send waits for it, and a failed load is retried next send.
const embedReady = new Map<string, Promise<Embed | undefined>>();
const embedder = () => {
  const profile = currentProfile();
  const name = embedModelOf(profile) ?? "";
  let ready = embedReady.get(name);
  if (!ready)
    embedReady.set(name, (ready = loadEmbedder(profile).catch((err) => {
      embedReady.delete(name);
      throw new Error(`Couldn't load the search model: ${err instanceof Error ? err.message : err}`);
    })));
  return ready;
};
// The sidebar merges look-alike topic names with it once it's here, so opening the sidebar never waits.
let embedLoaded: Embed | undefined;
// The shell's code loads now, while this deploy's files are still there, not on the first bash call hours later.
setTimeout(warmShell, 1500);

/** Per user turn: the packet it went with, the model, and the tools the answer used. */
type Packets = GH.Packets;

// Moves anything saved under the old key prefix to "beep:", once (same origin, so it carries over).
for (const old of Object.keys(localStorage).filter((k) => k.startsWith("long-con:"))) {
  const key = `beep:${old.slice(9)}`;
  const value = localStorage.getItem(old)!;
  localStorage.removeItem(old); // first, so a big history doesn't need room for two copies
  try {
    if (localStorage.getItem(key) === null) localStorage.setItem(key, value);
  } catch {
    localStorage.setItem(old, value);
  }
}

// Every setting, synced or this device only (settings.ts). Values older versions kept under their own keys move in once.
// The API key and GitHub sign-in are kept encrypted (vault.ts). A PR preview shares this storage with the live app, which
// may not know the encryption yet, so a preview only opens what's already encrypted. A browser that hangs doesn't hold the page.
const late = new AbortController();
const vault = await Promise.race([
  openVault(localStorage, [GH.AUTH_KEY, ...SETTINGS.filter((d) => d.kind === "secret").map((d) => secretKey(d.name))], !location.pathname.includes("/pr-preview/"), late.signal),
  new Promise<undefined>((ok) => setTimeout(() => (late.abort(), ok(undefined)), 3000)),
]);
const store = vault ?? localStorage;
addEventListener("storage", (e) => void vault?.reload(e.key));
const config = new Settings(localStorage, undefined, vault);
Sounds.setLevel(() => Number(config.get("sounds")));
/** When topics go quiet and get archived (core's topicTree), from the settings. */
const topicTimes = () => ({ quietDays: config.get<number>("topic-quiet"), archiveDays: config.get<number>("topic-archive") });

// Threads stay in localStorage (it caps out around 5 MB); the turn log and packets live in IndexedDB (see openLog and loadPackets).
const load = <T>(key: string, fallback: T): T => {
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
/** Saves the chat along with whatever another open tab saved since, which then shows here too. Resolves to whether it's all kept. */
const saveChat = async (): Promise<boolean> => {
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
    renderLog();
    if (app.classList.contains("side-open")) renderSidebar();
  }
  return kept;
};
let packetsReady = false;
let logReady = false;

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const app = document.querySelector<HTMLElement>(".app")!;
const log = $("log");
const form = $<HTMLFormElement>("form");
const input = $<HTMLTextAreaElement>("input");
const send = $<HTMLButtonElement>("send");
const status = $("status");
const callState = $("call-state");
const keyInput = $<HTMLInputElement>("key");
const modelSelect = $<HTMLSelectElement>("model");
const settings = $<HTMLDialogElement>("settings");
const sidebar = $("sidebar");
const scrim = $("scrim");
const search = $<HTMLInputElement>("search");

/** Every turn of the main chat, oldest first (docs/architecture.md, "The turn log format"). Filled once IndexedDB answers. */
const chatLog: LogTurn[] = [];
const threads: T.Thread[] = load("beep:threads", []);
/** Opens the log, moving older history into it (old per-day history, even one an old tab wrote after the move). Sends wait for it. */
const logOpened = Store.openLog(Files.logDb, localStorage).then(({ log, ready, error }) => {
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
const packets: Packets = load("beep:packets", {});
const packetsLoaded = logOpened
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
    renderLog();
  });
// Background jobs: core's Jobs registry, its records in IndexedDB. Sends wait for the load, so no job starts before the
// saved ones are in. A failed load never saves over the stored records: this page's jobs still run, but aren't saved or
// synced, and ids carry on from the last one this browser gave out.
const jobs = new Jobs([], jobChanged);
jobs.lastId = Number(localStorage.getItem("beep:job-id")) || 0;
let jobsReady = false;
const jobsLoaded = logOpened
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
    placeJobs(); // Jobs a reload cut off get their record now.
    renderJobs();
    renderLog();
  });
function saveJobs() {
  if (jobsReady) Files.saveJobs(jobs.list).catch(() => setStatus("Couldn't save background jobs to this browser's storage."));
}
/** The permissions the settings add up to; kept in step with them, in place, so a turn already running sees a change. */
const perms: P.Permissions = permissionsOf(config);
/** Undone standing rules, kept in step with the muted-rules setting in place. */
const mutedRules: string[] = [...config.get<string[]>("muted-rules")];
const saveMuted = () => config.set("muted-rules", [...mutedRules]);
/** Remembered notes the user removed (or put back); synced to GitHub beside the chat (remembered.ts). */
const noteMarks: R.NoteMarks = load("beep:note-marks", {});
const saveMarks = () => localStorage.setItem("beep:note-marks", JSON.stringify(noteMarks));
/** What the look-back read and saved (core's lookback.ts); synced to GitHub beside the chat. */
const lookBack: R.LookBack = R.mergeLookBack({ done: [], notes: [] }, load("beep:look-back", {}));
const saveLookBack = () => localStorage.setItem("beep:look-back", JSON.stringify(lookBack));
/** The look-back's notes, without those from a chat deleted here (a pull may bring them back with another device's). */
const lookBackKept = () => {
  const gone = GH.skipped({ store: localStorage });
  return R.lookBackSaved(lookBack, noteMarks).filter((n) => !gone.has(n.from.sessionId));
};
/** The remembered notes the packet gets: the main chat's, the side threads' and the look-back's, minus the removed ones. */
const keptNotes = () => [...R.rememberedNotes(chatLog, packets, threads, noteMarks), ...lookBackKept()];
/** Settings → Memory. Off: nothing new is saved and the packet gets only the standing rules. */
const memoryOn = () => config.get("memory") !== false;
const packetNotes = () => (memoryOn() ? keptNotes() : keptNotes().filter((n) => n.cue === RULE_CUE));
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
/**
 * The offers ledger (core's loops.ts): every offer and what happened to it, taps included. In IndexedDB next to the log,
 * and in the GitHub repo as offers.json. Read from the log until the saved one is in; a failed load never saves over it.
 */
let offers: Ledger = rebuildLedger([]);
let offersReady = false;
const offersLoaded = logOpened
  .then(() => Store.openOffers(Files.offersDb, chatLog, localStorage))
  .then(({ ledger, ready, error }) => {
    offers = ledger;
    offersReady = ready;
    if (error) setStatus(error);
  })
  .finally(() => renderLog());
const saveOffers = () => {
  if (offersReady) Files.offersDb.save(offers).catch(() => setStatus("Couldn't save your offers to this browser's storage."));
};
/** Every offer's state (side threads aren't part of it), for the sidebar and the chips under replies. */
let loopState: LoopState[] = [];
/** The turn ID of a loop's TurnRef, in the sessions loopState was walked on. */
let loopTurn: (ref: TurnRef) => string = () => "";
let loopsFor = "";
/** Catches the ledger up (only the turns it hasn't read) and rereads it when the chat or the taps changed since the last time. */
const refreshLoops = () => {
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
let topicMarks: TopicMark[] = load("beep:topic-marks", []);
/** Saves `perms` after code here changed it: each field to its setting. */
const savePerms = () => {
  const now = structuredClone(perms);
  for (const [name, field] of Object.entries(PERMISSION_SETTINGS)) config.set(name, now[field] ?? config.def(name).default);
};
/** Hooks made from the user's rules (add_hook), kept with the chat: here, in the export, and in the GitHub repo as hooks.json. */
const hooks: Hook[] = load<unknown[]>("beep:hooks", []).filter(isHook);
const saveHooks = () => localStorage.setItem("beep:hooks", JSON.stringify(hooks));
const spendLog: P.Spend[] = load<P.Spend[]>("beep:spend", []).filter((s) => Date.now() - s.at < 3_600_000);
// Full storage must not throw away the reply this call paid for; the cap still counts it in this tab.
const saveSpend = () => {
  try {
    localStorage.setItem("beep:spend", JSON.stringify(spendLog));
  } catch {}
};
const spend = { log: spendLog, record: (s: P.Spend) => (spendLog.push(s), saveSpend(), renderSpent()) };
/** Attached files not in the GitHub repo yet, path → base64. shortcut: kept for this page only; a reload before a save leaves them out of the repo (they stay in this browser). */
const unsavedFiles: Record<string, string> = {};
/** The first of `keys` IndexedDB has something under: a turn's things sit under its ID, or its old key from before the turn log. */
async function loadFirst<T>(load: (key: string) => Promise<T | undefined>, keys: string[]): Promise<T | undefined> {
  for (const k of keys) {
    const found = await load(k).catch(() => undefined);
    if (found) return found;
  }
  return undefined;
}

// ---------- Settings ----------

// Provider, key and model. Each provider keeps its own key and model (settings.ts providerSetting); Claude's keep their old names.
const providerSelect = $<HTMLSelectElement>("provider");
for (const p of PRESETS) providerSelect.add(new Option(p.name, p.id));
providerSelect.value = presetById(config.get<string>("provider")).id;
const preset = () => presetById(providerSelect.value);
const slot = (what: "key" | "model") => providerSetting(preset().id, what);
/** A provider setting's value, or null when it was never set (or the provider has no such setting). */
const slotValue = (what: "key" | "model") => (config.defs.has(slot(what)) && config.isSet(slot(what)) ? String(config.get(slot(what))) : null);
const setSlot = (what: "key" | "model", v: string) => void (config.defs.has(slot(what)) && config.set(slot(what), v));
const modelValue = () => modelSelect.value;
const currentProfile = () => profileOf(modelValue());
/** Never more than the model's profile was tuned for. */
const rawTurns = () => Math.min(config.isSet("raw-turns") ? config.get<number>("raw-turns") : Infinity, currentProfile().rawTurns);
/** What the model call needs, as sendTurn takes it. */
const demoOn = () => !!Demo.DEMO_URL && localStorage.getItem(Demo.DEMO_KEY) === "1";
const connection = () =>
  demoOn()
    ? { apiKey: "demo", model: Demo.DEMO_MODEL, provider: providerOf(presetById("anthropic"), "demo", Demo.DEMO_MODEL, PROFILES.claude.name), profile: PROFILES.claude, fetch: Demo.demoFetch, systemNote: Demo.DEMO_NOTE }
    : { apiKey: keyInput.value.trim(), model: modelValue(), provider: providerOf(preset(), keyInput.value.trim(), modelValue(), currentProfile().name), profile: currentProfile() };
/** Whether the on-device model's file is all in this browser; undefined until checked (a send then says if it isn't). */
let localReady: boolean | undefined;
/** What's still missing before a message can go, or "" when nothing is. */
const missing = () =>
  demoOn()
    ? Demo.demoLeft() > 0 ? "" : `That's the demo's ${Demo.DEMO_MESSAGES} messages. Add your own Claude key, or use the free on-device model, in Settings.`
    : preset().kind === "local"
    ? !hasWebGPU() ? NO_WEBGPU : localReady === false ? `Download ${localFile(modelValue()).name} in Settings first.` : ""
    : !keyInput.value.trim() ? `Add your ${preset().keyLabel} in Settings first.` : "";

function showProvider() {
  const p = preset();
  keyInput.value = slotValue("key") ?? "";
  keyInput.placeholder = p.keyPlaceholder;
  $("key-label").textContent = p.keyLabel;
  $("key-field").hidden = p.kind === "local";
  $("local-row").hidden = p.kind !== "local";
  const note = $("provider-note");
  note.replaceChildren(p.note);
  const link = (href: string, text: string) => Object.assign(document.createElement("a"), { href, target: "_blank", rel: "noopener", textContent: text });
  if (p.keyUrl) note.append(" ", link(p.keyUrl, "Get a key"), ".");
  const saved = slotValue("model");
  modelSelect.replaceChildren(...p.models.map((m) => new Option(m, m)));
  modelSelect.value = saved && p.models.includes(saved) ? saved : (p.models[0] ?? "");
  showProfile();
  if (p.kind === "local") void showLocal();
}
/** The on-device model's download: its size before anything downloads, a button, and progress. */
const localButton = $<HTMLButtonElement>("local-download");
const localProgress = $<HTMLProgressElement>("local-progress");
let downloading = false;
async function showLocal() {
  const m = localFile(modelValue());
  const status = $("local-status");
  localButton.hidden = true;
  if (!hasWebGPU()) return void status.replaceChildren(NO_WEBGPU);
  if (downloading) return;
  status.textContent = "Checking this browser for the model…";
  const have = await localStatus(m).catch(() => null);
  if (downloading) return;
  localReady = have?.complete;
  if (have?.complete) return void (status.textContent = `${m.name} is downloaded. It loads onto the GPU with your first message, which takes a few seconds.`);
  status.textContent = `${m.name} is a ${sizeOf(m.bytes)} download, once; it stays in this browser.${have?.stored ? ` ${sizeOf(have.stored)} is already here, so it picks up from there.` : ""}${have ? "" : " (Couldn't check this browser's storage.)"}`;
  localButton.textContent = have?.stored ? "Finish download" : `Download ${sizeOf(m.bytes)}`;
  localButton.hidden = false;
}
localButton.addEventListener("click", async () => {
  const m = localFile(modelValue());
  downloading = true;
  localButton.hidden = true;
  localProgress.hidden = false;
  try {
    await downloadInWorker(m, (done, total) => {
      localProgress.value = done / total;
      $("local-status").textContent = `Downloading ${m.name}: ${sizeOf(done)} of ${sizeOf(total)}. Keep this page open.`;
    });
    downloading = false;
  } catch (err) {
    downloading = false;
    localProgress.hidden = true;
    await showLocal();
    $("local-status").textContent = `The download stopped: ${err instanceof Error ? err.message : err}. ${$("local-status").textContent}`;
    return;
  }
  localProgress.hidden = true;
  await showLocal();
});
function showProfile() {
  // Loading starts as soon as the profile is known (#27); the sidebar's topic merging (#28) uses it once it's here.
  embedder().then((e) => {
    embedLoaded = e;
    if (app.classList.contains("side-open")) renderSidebar();
  }, () => {});
}
providerSelect.addEventListener("change", () => (config.set("provider", providerSelect.value), showProvider()));
keyInput.addEventListener("input", () => setSlot("key", keyInput.value.trim()));
modelSelect.addEventListener("change", () => (setSlot("model", modelSelect.value), showProfile()));

$("key-hint").textContent = `${vault ? "Encrypted" : "Kept"} in this browser. Goes only to api.anthropic.com.`;

// The plain settings, each drawn from its entry in settings.ts into its section.
for (const def of SETTINGS) if (def.section) document.querySelector(`[data-rows="${def.section}${def.advanced ? " advanced" : ""}"]`)!.append(settingRow(config, def));

showProvider();

// Permissions: a preset, per-tool and per-site overrides, and the hourly spending cap.
const RULES: Record<P.Rule, string> = { allow: "Allow", ask: "Ask", deny: "Block" };
const ruleSelect = (value: string, withDefault: boolean, defaultLabel = "Like the preset") => {
  const sel = document.createElement("select");
  if (withDefault) sel.add(new Option(defaultLabel, ""));
  for (const [v, label] of Object.entries(RULES)) sel.add(new Option(label, v));
  sel.value = value;
  return sel;
};
function renderSpent() {
  $("spent").textContent = `Spent in the last hour: $${P.spentLastHour(spendLog).toFixed(2)} of $${perms.capPerHour}.`;
}
function renderRules() {
  $("tool-rules").replaceChildren(...Object.entries(P.TOOL_NAMES).map(([tool, name]) => {
    const row = el("label", "rule-row");
    const sel = ruleSelect(perms.tools[tool] ?? "", true, P.READS_HISTORY.includes(tool) ? "Like Search past chats" : undefined);
    sel.addEventListener("change", () => {
      if (sel.value) perms.tools[tool] = sel.value as P.Rule;
      else delete perms.tools[tool];
      savePerms();
    });
    row.append(el("span", "", name), sel);
    return row;
  }), ...(perms.grants ?? []).map((grant) => {
    // Remembered GitHub writes ("Always allow" on a push or merge), each removable.
    const row = el("div", "rule-row");
    const del = btn("", "✕");
    del.setAttribute("aria-label", `Stop allowing ${grant}`);
    del.addEventListener("click", () => ((perms.grants = perms.grants!.filter((g) => g !== grant)), savePerms(), renderRules()));
    row.append(el("span", "", `Always allowed: ${grant}`), del);
    return row;
  }));
  $("site-rules").replaceChildren(...Object.entries(perms.sites).map(([host, rule]) => {
    const row = el("div", "rule-row");
    const sel = ruleSelect(rule, false);
    sel.setAttribute("aria-label", `Rule for ${host}`);
    sel.addEventListener("change", () => ((perms.sites[host] = sel.value as P.Rule), savePerms()));
    const del = btn("", "✕");
    del.setAttribute("aria-label", `Remove ${host}`);
    del.addEventListener("click", () => (delete perms.sites[host], savePerms(), renderRules()));
    row.append(el("span", "", host), sel, del);
    return row;
  }));
}
const siteRuleSelect = $<HTMLSelectElement>("site-rule");
for (const [v, label] of Object.entries(RULES)) siteRuleSelect.add(new Option(label, v));
$("site-add").addEventListener("click", () => {
  const field = $<HTMLInputElement>("site-host");
  const host = P.siteOf(field.value.includes("://") ? field.value : `https://${field.value.trim()}`);
  if (!host) return;
  perms.sites[host] = siteRuleSelect.value as P.Rule;
  field.value = "";
  savePerms();
  renderRules();
});

/** "Always allow": saves the rule, so it's not asked again. A GitHub write remembers only its own grant (one repo + branch or action). */
/** "Always allow": saves the rule (core's shared remember, #19) and says what it now allows. */
function remember(ask: Ask): string {
  const what = P.remember(perms, ask);
  savePerms();
  renderRules();
  return what;
}
/** An ask's Allow, Always allow (unless it asks every time) and Don't. */
const askButtons = (ask: Ask, choose: (ok: boolean, always?: boolean) => void) => [
  action("Allow", () => choose(true), true),
  ...(ask.fresh ? [] : [action(ask.site ? `Always allow ${ask.site}` : "Always allow", () => choose(true, true))]),
  action("Don't", () => choose(false)),
];

/** Cards waiting for a tap, each with the log it belongs in now: a redraw or a closed side thread puts it back or moves it. */
const asks = new Set<{ row: HTMLElement; home: () => HTMLElement }>();
const placeAsks = () => {
  for (const { row, home } of asks) {
    if (row.parentElement === home()) continue;
    home().append(row);
    home().scrollTop = home().scrollHeight;
  }
};
/**
 * Shows an ask as a card in a chat log and waits for a tap. "Always" saves the rule, so it's not asked again. A cancelled
 * turn counts as "Don't". It never takes the focus: someone still typing would answer it with their next space or Enter.
 */
const approver = (home: () => HTMLElement, signal?: AbortSignal, from = "") => (ask: Ask) =>
  new Promise<boolean>((resolve) => {
    if (signal?.aborted) return resolve(false);
    const row = el("div", "row assistant");
    const card = el("div", "approval");
    card.append(el("b", "", from + ask.label));
    if (ask.detail) card.append(el("pre", "", ask.detail));
    const acts = el("div", "acts");
    const waiting = { row, home };
    const choose = (ok: boolean, always = false) => {
      if (!asks.delete(waiting)) return;
      const what = always ? remember(ask) : "";
      acts.replaceWith(el("div", "done", ok ? (always ? `Allowed, and won't ask again for ${what}.` : "Allowed.") : "Not allowed."));
      resolve(ok);
    };
    acts.append(...askButtons(ask, choose));
    card.append(acts);
    row.append(card);
    asks.add(waiting);
    placeAsks();
    signal?.addEventListener("abort", () => choose(false), { once: true });
  });
$("show-key").addEventListener("click", (e) => {
  const show = keyInput.type === "password";
  keyInput.type = show ? "text" : "password";
  (e.currentTarget as HTMLElement).textContent = show ? "Hide" : "Show";
  (e.currentTarget as HTMLElement).setAttribute("aria-pressed", String(show));
});
// Privacy: anonymous reports, on unless turned off; the section stays hidden in a build with nowhere to send them.
const telemetryBox = $<HTMLInputElement>("telemetry");
$("privacy").hidden = !Telemetry.configured;
telemetryBox.checked = localStorage.getItem(Telemetry.TELEMETRY_KEY) !== "off";
telemetryBox.addEventListener("change", () => localStorage.setItem(Telemetry.TELEMETRY_KEY, telemetryBox.checked ? "on" : "off"));

/** Opens Settings, at a section when one is named. A phone starts at the list of sections and shows one at a time. */
function openSettings(section?: string) {
  settings.classList.toggle("in-pane", !!section);
  showPane(section ?? pane);
  settings.showModal();
  if (section === "model" && !narrow.matches && !keyInput.value) keyInput.focus();
  else if (section && narrow.matches) focusPane();
  else $("settings-nav").querySelector<HTMLElement>("[aria-current]")!.focus();
}
let pane = "model";
function showPane(name: string) {
  pane = name;
  for (const s of document.querySelectorAll<HTMLElement>("#settings-panes > section")) s.hidden = s.id !== `pane-${name}`;
  for (const b of document.querySelectorAll<HTMLElement>("#settings-nav button")) b.dataset.pane === name ? b.setAttribute("aria-current", "true") : b.removeAttribute("aria-current");
  $("settings-panes").scrollTop = 0;
}
const focusPane = () => $(`pane-${pane}`).querySelector("h3")!.focus();
$("settings-nav").addEventListener("click", (e) => {
  const name = (e.target as HTMLElement).closest<HTMLElement>("[data-pane]")?.dataset.pane;
  if (!name) return;
  showPane(name);
  settings.classList.add("in-pane");
  if (narrow.matches) focusPane();
});
$("settings-back").addEventListener("click", () => {
  settings.classList.remove("in-pane");
  $("settings-nav").querySelector<HTMLElement>("[aria-current]")!.focus();
});
$("open-settings").addEventListener("click", () => openSettings());
$("open-data").addEventListener("click", () => openSettings("data"));
settings.addEventListener("close", () => {
  keyInput.type = "password";
  input.focus();
});

// ---------- Save to GitHub: the same steps as Squiggle's setup ----------

const ghEnv: GH.Env = { store };
const ghBox = $("gh");
let ghLogin = "";
let ghSaved: Date | null = null;
/** A setup step is on screen, so the usual view stays out of its way. */
let ghStep = false;

const hint = (text: string) => el("p", "hint", text);
const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));
const actions = (...nodes: Node[]) => {
  const d = el("div", "gh-actions");
  d.append(...nodes);
  return d;
};
const action = (text: string, onClick: () => void, primary = false) => {
  const b = btn(primary ? "primary" : "", text);
  b.addEventListener("click", onClick);
  return b;
};
const away = (text: string, href: string, primary = false) => Object.assign(el("a", `button${primary ? " primary" : ""}`, text), { href, target: "_blank", rel: "noopener" });
const show = (...nodes: Node[]) => {
  ghStep = true;
  ghBox.replaceChildren(...nodes);
};

/** The usual view: signed out, or saving to a repo. */
function renderGitHub(note = "") {
  if (ghStep) return;
  if (!GH.signedIn(ghEnv)) return ghBox.replaceChildren(hint(note || "Keep a copy of every message, packet and tool call in a private repo of yours. GitHub will call the app “squiggle-github”: Beep shares its GitHub app with Squiggle, the project it grew out of."), actions(action("Sign in with GitHub", signIn, true)));
  if (!ghLogin) GH.login(ghEnv).then((l) => ((ghLogin = l), renderGitHub()), () => {});
  const repo = GH.savedRepo(ghEnv);
  if (!repo) return ghBox.replaceChildren(hint(note || "Signed in, but no repo yet."), actions(action("Find my repo", setUpRepo, true), action("Sign out", signOut)));
  const when = ghSaved ? `, last at ${ghSaved.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}` : "";
  ghBox.replaceChildren(
    hint(note || `${ghLogin ? `Signed in as ${ghLogin}. ` : ""}Each message saves to ${repo.owner}/${repo.name}${when}. Deleting here doesn't delete it there.`),
    actions(action("Save now", () => saveToGitHub(true)), action("Change repo", pickRepo), action("Sign out", signOut)),
  );
}

function fail(err: unknown) {
  ghStep = false;
  renderGitHub(errText(err));
}

async function signIn() {
  show(hint("Asking GitHub for a code…"));
  try {
    const flow = await GH.startSignIn(ghEnv);
    // One tap copies the code and opens GitHub's page, so it's just a paste there.
    const go = action("Copy code and open GitHub", () => {
      navigator.clipboard?.writeText(flow.user_code).catch(() => {});
      window.open("https://github.com/login/device", "_blank", "noopener");
      go.textContent = "Copied. Paste it on GitHub";
    }, true);
    show(hint("Enter this code on GitHub:"), el("div", "gh-code", flow.user_code), actions(go), hint("Waiting for you to approve… this continues on its own."));
    go.focus();
    await GH.finishSignIn(ghEnv, flow);
    await setUpRepo();
  } catch (err) {
    fail(err);
  }
}

/** After sign-in: make sure the app can see repos, then use the chats repo if there is one. */
async function setUpRepo() {
  show(hint("Signed in. Looking for your chats repo…"));
  try {
    if (!(await GH.installed(ghEnv))) {
      show(hint("Give the squiggle-github app access to your repos. This continues on its own when you come back."), actions(away("Give access on GitHub", GH.INSTALL_URL, true), action("I did it", setUpRepo)));
      addEventListener("focus", setUpRepo, { once: true });
      return;
    }
    const found = await GH.findRepo(ghEnv);
    if (found) return await connect(found);
    show(hint(`No chats repo yet. Beep saves to a private repo of yours named ${GH.REPO_NAME}.`), actions(action(`Create ${GH.REPO_NAME}`, createRepo, true), action("Use another repo", pickRepo)));
  } catch (err) {
    fail(err);
  }
}

async function createRepo() {
  show(hint("Creating it…"));
  try {
    await connect(await GH.createRepo(ghEnv));
  } catch (err) {
    if ((err as { code?: string }).code !== "cannot-create") return fail(err);
    // Squiggle's fallback: a pre-filled github.com/new, then give the app access, then find it.
    show(
      hint("GitHub didn't let Beep make it, so it's two quick steps on GitHub:"),
      actions(away("1. Create the repo", GH.NEW_REPO_URL, true), away("2. Give the app access", GH.INSTALL_URL)),
      actions(action("Done, continue", setUpRepo)),
    );
  }
}

async function pickRepo() {
  show(hint("Loading your repos…"));
  try {
    const repos = (await GH.accessibleRepos(ghEnv)).filter((r) => r.private).map((r) => r.full_name);
    // Type to filter what the app can see, or type any owner/name: useRepo checks it either way,
    // so a repo missing from the list (just renamed, not shared with the app yet) can still be tried.
    // An ARIA combobox (WAI-ARIA APG "list autocomplete"): focus stays in the field, arrows move through the list.
    const label = Object.assign(hint(repos.length ? "Type a private repo (owner/name), or pick one:" : "The GitHub app can't see any private repos yet. You can still type one (owner/name)."), { id: "gh-repo-label" });
    const input = Object.assign(el("input") as HTMLInputElement, { type: "text", placeholder: "owner/repo", autocomplete: "off", autocapitalize: "off", spellcheck: false });
    const list = Object.assign(el("div", "gh-repos"), { id: "gh-repo-list" });
    // The match count is spoken once per change here, not the whole list (the box itself is a live region).
    const status = el("span", "sr-only");
    for (const [k, v] of Object.entries({ role: "combobox", "aria-autocomplete": "list", "aria-controls": list.id, "aria-labelledby": label.id, "aria-expanded": "false" })) input.setAttribute(k, v);
    for (const [k, v] of Object.entries({ role: "listbox", "aria-labelledby": label.id, "aria-live": "off" })) list.setAttribute(k, v);
    status.setAttribute("role", "status");
    let shown: string[] = [];
    let active = -1;
    const matches = () => {
      const q = input.value.trim().toLowerCase();
      return repos.filter((r) => r.toLowerCase().includes(q));
    };
    const mark = (i: number) => {
      active = i;
      [...list.children].forEach((o, j) => o.setAttribute("aria-selected", String(j === i)));
      const opt = list.children[i];
      if (opt) {
        input.setAttribute("aria-activedescendant", opt.id);
        opt.scrollIntoView({ block: "nearest" });
      } else input.removeAttribute("aria-activedescendant");
    };
    const filter = () => {
      shown = matches();
      list.replaceChildren(
        ...shown.map((r, i) => {
          const o = Object.assign(el("div", "gh-option", r), { id: `gh-repo-${i}` });
          o.setAttribute("role", "option");
          o.addEventListener("mousedown", (e) => e.preventDefault()); // Keep focus in the field.
          o.addEventListener("click", () => connect(r));
          return o;
        }),
      );
      mark(-1);
      input.setAttribute("aria-expanded", String(shown.length > 0));
      status.textContent = repos.length ? `${shown.length} ${shown.length === 1 ? "repo matches" : "repos match"}` : "";
    };
    // Enter takes the highlighted repo, else the only match, else whatever was typed.
    const go = () => {
      const typed = input.value.trim();
      const pick = shown[active] ?? (shown.length === 1 && shown[0]!.toLowerCase() !== typed.toLowerCase() ? shown[0] : undefined);
      if (pick) return connect(pick);
      if (typed) connect(typed);
    };
    input.addEventListener("input", filter);
    input.addEventListener("keydown", (e) => {
      const n = shown.length;
      if (e.key === "ArrowDown" && n) mark((active + 1) % n);
      else if (e.key === "ArrowUp" && n) mark(active <= 0 ? n - 1 : active - 1);
      else if (e.key === "Home" && n && active >= 0) mark(0);
      else if (e.key === "End" && n && active >= 0) mark(n - 1);
      else if (e.key === "Enter") go();
      else if (e.key === "Escape" && (active >= 0 || input.value)) active >= 0 ? mark(-1) : ((input.value = ""), filter());
      else return;
      e.preventDefault();
      e.stopPropagation(); // Escape shouldn't also close the settings dialog.
    });
    const row = el("div", "key-row gh-pick");
    row.append(input, action("Use", go));
    filter();
    show(
      label,
      row,
      status,
      list,
      actions(away("Give the app access to another", GH.INSTALL_URL), action("Refresh", pickRepo), action("Back", () => ((ghStep = false), renderGitHub()))),
    );
  } catch (err) {
    fail(err);
  }
}

async function connect(fullName: string) {
  show(hint(`Connecting to ${fullName}…`));
  try {
    await GH.useRepo(ghEnv, fullName);
    config.newRepo();
    for (const what of ["threads", "hooks", "jobs", "note-marks", "look-back", "offers"]) localStorage.removeItem(`beep:${what}-saved`);
    ghStep = false;
    renderGitHub();
    saveToGitHub();
  } catch (err) {
    show(hint(errText(err)), actions(action("Pick another repo", pickRepo)));
  }
}

function signOut() {
  GH.signOut(ghEnv);
  ghLogin = "";
  ghStep = false;
  renderGitHub();
}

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

function saveToGitHub(loud = false) {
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
        if (merged !== offers) (offers = merged), saveOffers(), (loopsFor = "");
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

// ---------- Sidebar ----------

const narrow = matchMedia("(max-width: 760px)");
function setSidebar(open: boolean) {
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

function renderSidebar() {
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

/** Takes turns out of this browser's chat for good, and keeps a pull from bringing them back. */
function forget(turns: LogTurn[]) {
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

const MORE = `<svg viewBox="0 0 24 24"><path d="M5 12h.01M12 12h.01M19 12h.01"/></svg>`;
const CLOSE = `<svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"/></svg>`;
const BIN = `<svg viewBox="0 0 24 24"><path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/></svg>`;
const PENCIL = `<svg viewBox="0 0 24 24"><path d="M4 20h4L19 9l-4-4L4 16v4zM14 6l4 4"/></svg>`;

/** Changes a remembered note's value for later packets, everywhere it shows. Its key stays, so the edit syncs like a removal. */
function editNote(key: string, value: string) {
  noteMarks[key] = { removed: false, value, at: Date.now() };
  saveMarks();
  for (const chip of document.querySelectorAll<HTMLElement>(".note-chip")) if (chip.dataset.note === key) chip.dispatchEvent(new Event("redraw"));
  renderSidebar();
}

/** Removes a remembered note from later packets, or puts it back, everywhere it shows. */
function markNote(key: string, removed: boolean) {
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
    topicMarks = markThread(topicMarks, area, t, !t.done, now.getTime(), chatLog.at(-1)?.id);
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

/** Jumps to a turn: in the main chat, or opens the side thread it's in. */
function jumpAny(key: string) {
  // Keys are turn IDs; a key in "<session id>#<index>" form is a turn without one (a side thread's wrap-up line).
  const sessionId = key.slice(0, key.lastIndexOf("#"));
  const side = threads.find((t) => t.turns.some((x) => x.id === key) || T.threadSessionId(t) === sessionId);
  if (!side) return jumpTo(key);
  if (narrow.matches) setSidebar(false);
  showThread(side);
}

function jumpTo(key: string) {
  const back = chatLog.length - chatLog.findIndex((t) => t.id === key);
  if (back <= chatLog.length && back > shownTurns) showEarlier(back + 20);
  const row = log.querySelector<HTMLElement>(`[data-key="${CSS.escape(key)}"]`);
  if (!row) return;
  if (narrow.matches) setSidebar(false);
  row.scrollIntoView({ behavior: "smooth", block: "center" });
  row.classList.add("flash");
  setTimeout(() => row.classList.remove("flash"), 1600);
}

// Copy for Claude: the recent chat as text, packets and calls included, to paste into a chat about Beep. Only shows
// after opening the app once with #debug in the URL (shortcut: a hidden switch for the developer, not a feature yet).
// Safari adds a typed #debug to an open page without reloading it, so the hash is watched too.
const debugSwitch = () => {
  if (location.hash === "#debug") localStorage.setItem("beep:debug", "1");
  $("copy-chat").hidden = localStorage.getItem("beep:debug") !== "1";
};
debugSwitch();
addEventListener("hashchange", debugSwitch);
const clip = (s = "", n = 800) => (s.length > n ? `${s.slice(0, n)}… (${s.length - n} more chars)` : s);
function chatForClaude(turns: readonly LogTurn[]): string {
  const c = connection();
  const out = [`# Beep chat, ${turns.length} messages, copied ${new Date().toISOString()}`, `provider ${preset().id} · model ${c.model} · profile ${c.profile.name} · ${location.href.split("#")[0]}`];
  const calls = (steps?: readonly Step[]) => (steps ?? []).filter((s) => s.tool).map((s) => `- ${s.label}${s.isError ? " (error)" : ""}\n  ${clip(s.output).replace(/\n/g, "\n  ")}`);
  for (const t of turns) {
    out.push("", `## ${t.role} · ${t.at} · ${t.id}`, t.content);
    const p = packets[t.role === "user" ? t.id : ""];
    if (p) {
      out.push("", `### packet (${p.tokens} tokens, ${p.raw} raw turns, ${p.model})`, p.text || "(empty)");
      if (p.prefetch?.length) out.push("", "### prefetched", ...calls(p.prefetch));
    }
    const steps = t.role === "assistant" ? packets[t.re ?? ""]?.steps : undefined;
    if (steps?.some((s) => s.tool)) out.push("", "### calls", ...calls(steps));
  }
  return out.join("\n");
}
$("copy-chat").addEventListener("click", () => {
  // No prompt first: Safari only lets a tap write the clipboard straight away.
  settings.close(); // the line that says it worked is behind it
  const turns = chatLog.slice(-40);
  void navigator.clipboard.writeText(chatForClaude(turns)).then(
    () => setStatus(`Copied the last ${turns.length} messages. Paste them to Claude.`, true),
    () => setStatus("Couldn't copy: this browser blocked the clipboard."),
  );
});

/** Says so and returns true while a reply is on its way: it would write itself back into a chat being deleted or replaced. */
const busy = () => {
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
const chatParts: Record<string, { get: () => unknown; set: (v: unknown) => void }> = {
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
      closeThread();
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
      renderJobs();
    },
  },
};
/** Puts a chat in place of this one, in every open tab. */
async function replaceChat(turns: LogTurn[], data: Record<string, unknown>) {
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
  renderLog();
  renderSidebar();
}

$("export").addEventListener("click", async () => {
  const files = await homeFiles().catch(() => ({}));
  const parts = Object.fromEntries(Object.entries(chatParts).map(([name, part]) => [name, part.get()]));
  const blob = new Blob([JSON.stringify({ log: chatLog, files, ...parts }, null, 2)], { type: "application/json" });
  const a = el("a") as HTMLAnchorElement;
  a.href = URL.createObjectURL(blob);
  a.download = `beep-${new Date().toISOString().slice(0, 10)}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 60_000); // a big file may still be on its way to disk
});

$<HTMLInputElement>("import").addEventListener("change", async (e) => {
  const file = (e.target as HTMLInputElement).files?.[0];
  (e.target as HTMLInputElement).value = "";
  if (!file) return;
  await Promise.all([packetsLoaded, jobsLoaded, offersLoaded]);
  if (busy()) return;
  try {
    const data = JSON.parse(await file.text());
    // Only the shapes the chat reads get in (a log, or an export from before it); anything else is refused.
    if (data && typeof data === "object" && Array.isArray(data.history)) cleanTopics(data.history);
    const imported = Store.asLog(data ?? {});
    if (!imported) throw new Error("That file isn't a Beep export (or it has a day without a date).");
    cleanTopics([{ id: "", turns: imported }]); // a log's topics too, so bad data can't reach topicTree
    // Its hooks come in turned off, and the prompt says how many, so none starts running unnoticed.
    const incoming = importHooks(data.hooks, sessionsOf(imported));
    const note = incoming.length ? ` It brings ${incoming.length} ${incoming.length === 1 ? "hook" : "hooks"} from your rules, turned off: turn each on under its message.` : "";
    const any = chatLog.length || threads.length;
    if ((any || incoming.length) && !confirm(`${any ? "Replace the chat in this browser, with its side threads and what Beep remembers, with the imported one?" : "Import this chat?"}${note}`)) return;
    if (busy()) return;
    const files = data.files && typeof data.files === "object" ? Object.entries(data.files).filter(([p, c]) => p.startsWith("/home/") && typeof c === "string") : [];
    // Turns in the file that were deleted here before are wanted again.
    GH.unskipTurns(ghEnv, imported.flatMap((t) => (t.legacy ? [t.id, dayOf(t)] : [t.id])));
    await replaceChat(imported, data);
    await replaceHome(Object.fromEntries(files) as Record<string, string>);
    logReady = true; // An import replaces a saved chat that couldn't be read, too.
    $("unsaved").hidden = true;
    saveToGitHub();
  } catch (err) {
    alert(err instanceof Error ? err.message : String(err));
  }
});

$("clear").addEventListener("click", async () => {
  if (busy() || !confirm("Delete the whole chat from this browser: messages, side threads, what Beep remembers, and its files (with the shell's git clones)? This can't be undone. Export first if you want a copy; attached photos and PDFs aren't in it.")) return;
  await Promise.all([packetsLoaded, jobsLoaded, offersLoaded]);
  if (busy()) return;
  forget([...chatLog]);
  localStorage.removeItem(FILES_KEY);
  for (const w of Outbox.waiting(localStorage)) dropUnsent(w.id);
  await clearFiles().catch((e) => alert(`The shell's files couldn't be deleted: ${e?.message ?? e}`));
  await replaceChat([], {}).catch((e) => alert(`The chat couldn't be deleted: ${e?.message ?? e}`));
});

// ---------- Chat ----------

function el(tag: string, className = "", text = "") {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

const btn = (className = "", text = "") => Object.assign(el("button", className, text), { type: "button" }) as HTMLButtonElement;

/** Message markdown as DOM. markdown.ts keeps raw HTML off, so nothing in a message can inject markup. */
function richText(text: string) {
  const template = document.createElement("template");
  template.innerHTML = renderMarkdown(text);
  return template.content;
}

/** A sent message waiting on its reply, rendered like the saved bubble it turns into. */
function pendingBubble(message: string, voice = false) {
  const bubble = el("div", "bubble last");
  if (message) bubble.append(richText(voice ? Voice.unmarkWords(message) : message));
  else bubble.textContent = "(attached)";
  if (voice) markVoice(bubble);
  return bubble;
}

/** Puts the call mark at the start of the first line, inside the paragraph so it sits on the text's baseline. */
function markVoice(bubble: HTMLElement) {
  const first = bubble.firstElementChild;
  (first?.tagName === "P" ? first : bubble).prepend(waveform());
}

/** The mark on a message said on a call. */
function waveform() {
  const icon = el("span", "voice-mark");
  icon.setAttribute("role", "img");
  icon.setAttribute("aria-label", "Said on a call");
  icon.innerHTML = `<svg viewBox="0 0 24 24"><path d="M3 10v4M7 6v12M11 3v18M15 7v10M19 10v4"/></svg>`;
  return icon;
}

let lastDay = "";
let lastRow: HTMLElement | null = null;

function addTurn(turn: LogTurn, animate: boolean) {
  const { role, content } = turn;
  const voice = role === "user" && !!turn.voice;
  log.querySelector(".empty")?.remove();
  // Calendar-day headers are display only; sessions (30-minute gaps) are what the packet uses.
  if (dayOf(turn) !== lastDay) {
    log.append(el("div", "day", dayName(dayOf(turn))));
    lastDay = dayOf(turn);
    lastRow = null;
  }
  // Consecutive bubbles from one side group like a text thread: only the last keeps its tail.
  if (lastRow?.classList.contains(role)) lastRow.querySelector(".bubble")?.classList.remove("last");
  const packet = packets[role === "user" ? turn.id : (turn.re ?? "")];
  // What the model said between tool calls comes first, a bubble each with the calls after it, then the reply.
  const steps = role === "assistant" ? packet?.steps : undefined;
  const said = steps?.some((s) => s.text) ? rounds(steps) : undefined;
  for (const r of said ?? []) log.append(roundRow(r).row);
  const row = el("div", `row ${role}`);
  row.dataset.key = turn.id;
  const bubble = el("div", `bubble last${animate ? "" : " still"}`);
  bubble.append(richText((said ? replyText(content, steps!) : voice ? Voice.unmarkWords(content) : content).replace(ATTACHED, "")));
  if (voice) markVoice(bubble);
  const more = btn("more-button");
  more.setAttribute("aria-label", "Message options");
  more.setAttribute("aria-haspopup", "menu");
  more.innerHTML = MORE;
  more.addEventListener("click", () => {
    const at = more.getBoundingClientRect();
    openMenu(bubble, at.left, at.bottom + 4, more);
  });
  const line = el("div", "line");
  line.append(bubble, more);
  row.append(line);
  if (ATTACHED.test(content)) showSavedFiles(row, Store.storeKeys(turn));
  if (packet && role === "user") {
    const empty = "Nothing older matched, so no packet went to the model, only the last reply and your message.";
    const parts = peek(`<path d="M21 16V8l-9-5-9 5v8l9 5 9-5zM3.3 7L12 12l8.7-5M12 22V12"/>`, GH.packetLabel(packet), packet.text || (packet.prefetch?.length ? "" : empty));
    // The calls made for the model before it saw the message, one row each with its query and result, under the block.
    if (packet.prefetch?.length) {
      const [chip, box] = parts as [HTMLElement, HTMLElement];
      const calls = toolCalls(packet.prefetch).parts[1]!;
      if (!packet.text) box.remove();
      chip.addEventListener("click", () => (calls.hidden = chip.getAttribute("aria-expanded") !== "true"));
      row.append(chip, ...(packet.text ? [box] : []), calls);
    } else row.append(...parts);
    // The demo points at the packet until it's been opened once: it's the whole idea.
    if (demoOn() && !localStorage.getItem(Demo.SEEN_PACKET_KEY)) {
      const chip = parts[0] as HTMLElement;
      const tip = el("p", "coach", "↑ That's the packet: everything Beep found in the old chats and handed Claude before it read your message. Tap it to read it.");
      chip.classList.add("coached");
      chip.addEventListener("click", () => {
        localStorage.setItem(Demo.SEEN_PACKET_KEY, "1");
        log.querySelectorAll(".coach").forEach((c) => c.remove());
        log.querySelectorAll(".coached").forEach((c) => c.classList.remove("coached"));
      }, { once: true });
      chip.after(tip);
    }
  }
  if (steps?.length && !said) row.append(...toolCalls(steps).parts);
  // Only the note's key matters for its chip, so its place in a session is left out.
  if (role === "assistant") for (const n of R.notesFromSteps(steps, turn.re ?? "", "", 0, "")) row.append(noteChip(n));
  // A rule the packet will pin from now on says so under the message, with undo, so a stray "always" can't stick unseen.
  if (role === "user") for (const rule of extractRules(content)) row.append(ruleChip(rule));
  if (role === "user") row.append(...hookChips(content));
  const branches = threads.filter((t) => t.parent === row.dataset.key && t.turns.length);
  for (const t of branches) {
    const chip = btn("replies", `${t.turns.length / 2} ${t.turns.length === 2 ? "reply" : "replies"} · ${t.title}`);
    chip.addEventListener("click", () => showThread(t));
    row.append(chip);
  }
  log.append(row);
  lastRow = row;
  for (const t of threads.filter((t) => t.wrap && t.after === row.dataset.key)) {
    log.append(recordCard(t));
    lastRow = null;
  }
  for (const j of jobs.list.filter((j) => j.after === row.dataset.key)) {
    log.append(jobCard(j));
    lastRow = null;
  }
}

/** "Remembered “topic: value” · Remove" under the reply that saved it, so a note never sticks unseen. */
function noteChip(n: R.SavedNote) {
  const chip = btn("replies note-chip");
  chip.dataset.note = n.key;
  const show = () => {
    const value = noteMarks[n.key]?.value ?? n.value;
    chip.textContent = noteMarks[n.key]?.removed ? `Removed “${n.topic}: ${value}” from notes · Put it back` : `Remembered “${n.topic}: ${value}” · Remove`;
  };
  chip.addEventListener("click", () => markNote(n.key, !noteMarks[n.key]?.removed));
  chip.addEventListener("redraw", show);
  show();
  return chip;
}

const ruleChipText = (rule: string) => (mutedRules.includes(rule) ? "Not a standing rule · Pin it" : "Pinned as a standing rule · Undo");
function ruleChip(rule: string) {
  const chip = btn("replies rule-chip");
  chip.dataset.rule = rule;
  chip.addEventListener("click", () => {
    const i = mutedRules.indexOf(rule);
    if (i >= 0) mutedRules.splice(i, 1);
    else mutedRules.push(rule);
    saveMuted();
  });
  chip.textContent = ruleChipText(rule);
  return chip;
}

/** The hooks made from a rule in this message: what each runs, one tap to turn it off (or back on), one to remove it. */
function hookChips(content: string) {
  return hooks.filter((h) => saidIn(h.rule, content)).map((h) => {
    const wrap = el("div", "hook");
    const toggle = btn("replies");
    const remove = btn("replies", "Remove");
    const show = () => (toggle.textContent = `${h.off ? "Hook off" : "Hook"}: ${h.when} ${h.match}, runs ${h.run}${h.scope === "everywhere" ? "" : ` in ${h.scope}`} · ${h.off ? "Turn on" : "Turn off"}`);
    const changed = () => (saveHooks(), saveToGitHub());
    toggle.addEventListener("click", () => ((h.off ? delete h.off : (h.off = true)), changed(), show()));
    remove.addEventListener("click", () => {
      removeHook(hooks, h);
      changed();
      wrap.remove();
    });
    show();
    wrap.append(toggle, remove);
    return wrap;
  });
}

/** The part of a call's input its one-line label leaves out: a long command or code, whole. */
function fullInput(s: Step): string {
  const command = typeof s.input?.command === "string" ? s.input.command : "";
  if ((s.tool === "bash" || s.tool === "bash_code_execution") && command && !s.label.includes(command)) return `$ ${command}`;
  if (s.tool === "code_execution" && typeof s.input?.code === "string") return s.input.code;
  // Any other call shows the exact parameters it was made with.
  if (s.tool && s.tool !== "bash" && s.input && Object.keys(s.input).length) return `${s.tool} ${JSON.stringify(s.input)}`;
  return "";
}

const TOOLS_ICON = `<path d="M4 17l6-5-6-5M12 19h8"/>`;

/**
 * The ">_ N tool calls" chip under a bubble, opening a list with one row per call: the label, and its output behind
 * its own toggle. `update` redraws it in place as a live turn's calls start and finish, keeping open rows open.
 */
function toolCalls(steps: readonly Step[]) {
  const chip = btn("packet-chip");
  chip.setAttribute("aria-expanded", "false");
  const list = el("div", "steps");
  list.hidden = true;
  chip.addEventListener("click", () => {
    list.hidden = !list.hidden;
    chip.setAttribute("aria-expanded", String(!list.hidden));
  });
  // A page the model ran `preview` on shows under the calls, live.
  const previews = el("div", "previews");
  const shownPages = new Set<string>();
  const update = (now: readonly Step[]) => {
    for (const s of now)
      for (const file of s.tool === "bash" && s.output ? previewsIn(s.output) : [])
        if (!shownPages.has(file)) (shownPages.add(file), previews.append(previewCard(file)));
    for (const s of now)
      for (const path of s.tool === "bash" && s.output ? downloadsIn(s.output) : [])
        if (!shownPages.has(`download ${path}`)) (shownPages.add(`download ${path}`), previews.append(downloadCard(path)));
    chip.innerHTML = `<svg viewBox="0 0 24 24">${TOOLS_ICON}</svg>`;
    chip.append(`${now.length} tool ${now.length === 1 ? "call" : "calls"}`);
    chip.hidden = !now.length;
    const open = new Set([...list.children].flatMap((c, i) => ((c as HTMLDetailsElement).open ? [i] : [])));
    list.replaceChildren(
      ...now.map((s, i) => {
        const item = document.createElement("details");
        const input = fullInput(s);
        const body = s.output === undefined && !input ? undefined : [input, s.output === undefined ? "" : s.output || "(no output)", s.truncated ? "(cut short here; the whole output is in your GitHub copy)" : ""].filter(Boolean).join("\n\n");
        item.className = `step${s.running ? " running" : ""}${body === undefined ? " bare" : ""}${s.isError ? " error" : ""}`;
        item.open = open.has(i) && body !== undefined;
        const summary = el("summary", "", s.label);
        item.append(summary);
        if (body === undefined) summary.addEventListener("click", (e) => e.preventDefault());
        else item.append(el("div", "step-out", body));
        return item;
      }),
    );
  };
  update(steps);
  return { parts: [chip, list, previews], update };
}

/** A download button for a file or folder the model offered: built from the files when clicked, so it's what's there now. */
function downloadCard(path: string) {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const b = btn("download-card", `Download ${name}`);
  b.title = path;
  b.addEventListener("click", async () => {
    b.disabled = true;
    try {
      const { name: file, blob } = await downloadBlob(path);
      const a = Object.assign(document.createElement("a"), { href: URL.createObjectURL(blob), download: file });
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
    } catch (e) {
      b.textContent = `Can't download ${name}: it's not in your files anymore`;
      console.warn("download", e);
    }
    b.disabled = false;
  });
  return b;
}

/** A live look at a page from the shell's files, in a sandboxed frame: links between its pages open here, others in a tab. */
function previewCard(file: string) {
  const root = file.slice(0, file.lastIndexOf("/"));
  let page = file;
  const card = el("div", "preview-card");
  const path = el("span", "preview-path");
  const reload = btn("", "Reload");
  const grow = btn("", "Full page");
  const head = el("div", "preview-head");
  head.append(path, reload, grow);
  const frame = document.createElement("iframe");
  frame.setAttribute("sandbox", "allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox");
  frame.title = "Preview of the site";
  const show = async () => {
    path.textContent = page.replace(/^\/repos\//, "");
    frame.srcdoc = await previewHtml(page, root).catch((e) => `<p style="font:14px system-ui;color:#888;padding:12px">Can't show ${page.replace(/[<&]/g, "")}: ${String((e as Error).message ?? e).replace(/[<&]/g, "")}</p>`);
  };
  reload.addEventListener("click", () => void show());
  // Full page: the card itself goes fixed over the app, so the frame isn't moved and nothing reloads.
  const full = (on: boolean) => {
    card.classList.toggle("full", on);
    grow.textContent = on ? "Close" : "Full page";
    document.body.style.overflow = on ? "hidden" : "";
  };
  grow.addEventListener("click", () => full(!card.classList.contains("full")));
  document.addEventListener("keydown", (e) => e.key === "Escape" && card.classList.contains("full") && full(false));
  const onMessage = (e: MessageEvent) => {
    if (!card.isConnected) return window.removeEventListener("message", onMessage);
    const to = e.source === frame.contentWindow ? previewTarget(page, (e.data as { beepPreview?: string })?.beepPreview, root) : undefined;
    if (to) ((page = to), void show());
  };
  window.addEventListener("message", onMessage);
  card.append(head, frame);
  void show();
  return card;
}

/** One thing the model said between tool calls, as its own bubble, with the chip for the calls after it. */
function roundRow(r: { text?: string; steps: readonly Step[] }, animate = false) {
  const row = el("div", "row assistant");
  if (r.text) {
    const bubble = el("div", `bubble${animate ? "" : " still"}`);
    bubble.append(richText(r.text));
    row.append(bubble);
  }
  const calls = toolCalls(r.steps);
  row.append(...calls.parts);
  return { row, update: calls.update };
}

/**
 * A running turn's tool calls, under `anchor` (the typing bubble) like a finished reply's. Once the model says
 * something between calls, each thing it says shows above as its own bubble with the calls after it, as the finished
 * turn will show them.
 */
function liveTurn(anchor: HTMLElement) {
  const lead = toolCalls([]);
  anchor.append(...lead.parts);
  const shown: { row: HTMLElement; update: (steps: readonly Step[]) => void }[] = [];
  const update = (steps: readonly Step[]) => {
    const groups = rounds(steps);
    groups.forEach((g, i) => {
      if (groups.length === 1 && !g.text) return lead.update(g.steps);
      if (!shown[i]) {
        // The calls made before it said anything move up into their own row, above its first bubble.
        if (!g.text) {
          const row = el("div", "row assistant");
          row.append(...lead.parts);
          shown[i] = { row, update: lead.update };
        } else shown[i] = roundRow(g, true);
        shown[i]!.row.classList.add("live");
        anchor.before(shown[i]!.row);
      }
      shown[i]!.update(g.steps);
    });
  };
  return { update, remove: () => shown.forEach((s) => s.row.remove()) };
}

/** A small chip under a bubble that opens a monospace box. */
function peek(icon: string, label: string, text: string) {
  const chip = btn("packet-chip");
  chip.setAttribute("aria-expanded", "false");
  chip.innerHTML = `<svg viewBox="0 0 24 24">${icon}</svg>`;
  chip.append(label);
  const box = el("div", "packet");
  box.append(...linkTurns(text));
  box.hidden = true;
  chip.addEventListener("click", () => {
    box.hidden = !box.hidden;
    chip.setAttribute("aria-expanded", String(!box.hidden));
  });
  return [chip, box];
}

/** A turn the packet names, by its whole ID or by the tag that ends it ("assistant [rje3]: …"), made a link to that message. */
const TURN_REF = /\b\d{8}-\d{9}-[a-z0-9]{4}\b|(?<=\[)[a-z0-9]{4}(?=\])/g;
/** Turn IDs by their last four characters, rebuilt when the chat changed. */
let tails = new Map<string, string[]>();
let tailsFor = "";
function byTail() {
  const key = `${chatLog.length}|${chatLog.at(-1)?.id}`;
  if (key !== tailsFor) {
    tailsFor = key;
    tails = new Map();
    for (const { id } of chatLog) tails.set(id.slice(-4), [...(tails.get(id.slice(-4)) ?? []), id]);
  }
  return tails;
}
function linkTurns(text: string): Node[] {
  const out: Node[] = [];
  let at = 0;
  for (const m of text.matchAll(TURN_REF)) {
    const full = m[0].length > 4 ? m[0] : (byTail().get(m[0]) ?? []);
    if (Array.isArray(full) && full.length !== 1) continue;
    out.push(document.createTextNode(text.slice(at, m.index)));
    const link = btn("turn-link", m[0]);
    link.title = "Show this message";
    link.addEventListener("click", () => jumpAny(Array.isArray(full) ? full[0]! : full));
    out.push(link);
    at = m.index + m[0].length;
  }
  out.push(document.createTextNode(text.slice(at)));
  return out;
}
/** How many of the newest turns are on screen: a chat of thousands would take the page seconds to draw. Grows by scrolling up. */
const PAGE = 200;
let shownTurns = PAGE;
/** Draws more, with what's on screen staying where it is. */
function showEarlier(turns = shownTurns + PAGE) {
  const fromEnd = log.scrollHeight - log.scrollTop;
  shownTurns = turns;
  renderLog();
  log.scrollTop = log.scrollHeight - fromEnd;
}
const earlier = btn("earlier", "Show earlier messages");
earlier.addEventListener("click", () => showEarlier());
new IntersectionObserver((seen) => seen.at(-1)!.isIntersecting && showEarlier(), { root: log, rootMargin: "600px 0px 0px" }).observe(earlier);
function renderLog() {
  // What a reply on its way has on screen (the message, live calls, typing dots) isn't in the log yet, so it moves over.
  const live = [...log.children].filter((n) => n.matches(".pending, .typing-row, .live"));
  log.replaceChildren();
  lastDay = "";
  lastRow = null;
  if (!logReady && !chatLog.length) return; // Still opening: no "empty chat" flash.
  if (!chatLog.length) {
    const empty = el("div", "empty");
    empty.append(el("h1", "", "One chat, forever"), el("p", "", "Text like you would a friend. Every reply gets a fresh packet of what matters from everything you've said, and you can peek at it under each message."));
    const links = el("p", "links");
    const go = (href: string, text: string) => Object.assign(el("a", "", text), { href, target: "_blank", rel: "noopener" });
    links.append(go("blog/intro/", "How it works"), " · ", go("blog/research/", "The research"), " · ", go("https://github.com/KealJones/beep", "Code"));
    empty.append(links);
    log.append(empty);
  }
  refreshLoops();
  if (chatLog.length > shownTurns) log.append(earlier);
  for (const t of chatLog.slice(-shownTurns)) addTurn(t, false);
  // Jobs that ended during the reply still on its way: at the bottom until that reply is saved.
  for (const j of jobs.list.filter((j) => j.status !== "running" && !j.after)) log.append(jobCard(j));
  if (live.length) log.querySelector(".empty")?.remove(), log.append(...live);
  placeAsks();
  log.scrollTop = log.scrollHeight;
}

/** A small card over a composer. News fades by itself; a problem stays until it's closed or the next message goes. */
function notify(box: HTMLElement, text: string, news = false) {
  box.replaceChildren();
  box.classList.toggle("news", news);
  if (!text) return;
  const words = el("span", "", text);
  const close = btn("icon");
  close.setAttribute("aria-label", "Dismiss");
  close.innerHTML = CLOSE;
  close.addEventListener("click", () => box.replaceChildren());
  box.append(words, close);
  if (news) setTimeout(() => words.isConnected && box.replaceChildren(), 6000);
}
function setStatus(text: string, news = false) {
  notify(status, text, news);
}
/** What went wrong with a send, in words: a browser says only "Failed to fetch" or "Load failed" when it can't connect. */
const sendError = (err: unknown) => (err instanceof TypeError && /fetch|load failed|network/i.test(err.message) ? "Couldn't connect. Check your internet, then send again." : errText(err));

function showTyping(on: boolean) {
  log.querySelector(".typing-row")?.remove();
  if (!on) return;
  const row = el("div", "row assistant typing-row");
  const bubble = el("div", "bubble last");
  bubble.setAttribute("role", "img");
  bubble.setAttribute("aria-label", "Beep is typing");
  bubble.append(el("span", "typing-dots"));
  bubble.firstElementChild!.append(el("i"), el("i"), el("i"));
  row.append(bubble);
  log.append(row);
  log.scrollTop = log.scrollHeight;
}

const sync = () => {
  const typed = !!input.value.trim() || mainFiles.files.length > 0 || mainQuotes.size > 0;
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

// ---------- Background jobs ----------

/** A short fingerprint of a text (FNV-1a), to tell whether it changed since the last save. */
const hash = (text: string) => {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
  return (h >>> 0).toString(36) + text.length.toString(36);
};
const latestKey = () => {
  return chatLog.at(-1)?.id;
};
/** Ended jobs with no place yet show after the latest message, and move there for good. */
function placeJobs() {
  const key = latestKey();
  for (const j of jobs.list) {
    if (j.status === "running" || j.after || !key) continue;
    j.after = key;
    log.querySelector(`[data-job="${j.id}"]`)?.remove();
    log.append(jobCard(j));
  }
}

/** A job started, ended or was stopped. Its record is posted where it came from; the model sees it with the next message. */
function jobChanged(job: Job) {
  if (job.status === "running") localStorage.setItem("beep:job-id", job.id);
  else {
    Telemetry.jobEnded(job);
    if (job.thread) job.threadAt = threads.find((t) => t.id === job.thread)?.turns.length ?? 0;
    // During a reply the record waits at the bottom, and takes its place once that reply is saved.
    if (replying()) log.append(jobCard(job));
    else placeJobs();
    if (job.thread && openThread?.id === job.thread) threadLog.append(jobCard(job)), (threadLog.scrollTop = threadLog.scrollHeight);
    log.scrollTop = log.scrollHeight;
    saveToGitHub();
  }
  saveJobs();
  renderJobs();
}

/** A finished job's record: what ran, how it ended, and its output behind a tap. */
function jobCard(job: Job) {
  const card = el("details", "record job");
  card.dataset.job = job.id;
  const summary = el("summary");
  const thread = job.thread && threads.find((t) => t.id === job.thread);
  summary.append(el("b", "", jobHeadline(job) + (thread ? ` · side thread “${thread.title}”` : "")), el("code", "", `$ ${job.command}`));
  card.classList.toggle("error", job.status !== "done");
  card.append(summary, el("pre", "", job.output?.trim() || "(no output)"));
  return card;
}

/**
 * A job's ask (a GitHub write from its command) waits here, not in a chat log, since a redraw of the log or a switch of
 * side thread would take a card there away. It shows on the job's row until answered, or until the job stops or times out.
 */
const jobAsks = new Map<string, { ask: Ask; answer: (ok: boolean, always?: boolean) => void }>();
function approveJob(jobId: string, ask: Ask, signal: AbortSignal) {
  return new Promise<boolean>((resolve) => {
    if (signal.aborted) return resolve(false);
    const answer = (ok: boolean, always = false) => {
      if (!jobAsks.has(jobId)) return;
      jobAsks.delete(jobId);
      signal.removeEventListener("abort", no);
      if (ok && always) remember(ask);
      resolve(ok);
      renderJobs();
    };
    const no = () => answer(false);
    signal.addEventListener("abort", no, { once: true });
    jobAsks.set(jobId, { ask, answer });
    renderJobs();
  });
}

/** The running jobs over each composer, each with a stop button and any ask it's waiting on. */
function renderJobs() {
  const running = jobs.running();
  for (const box of [$("jobs"), $("thread-jobs")]) {
    box.hidden = !running.length;
    box.replaceChildren(
      ...running.map((j) => {
        const row = el("div", "job");
        const stop = action("Stop", () => jobs.stop(j.id));
        stop.setAttribute("aria-label", `Stop job ${j.id}`);
        row.append(el("span", "spinner"), el("code", "", `Job ${j.id}: $ ${j.command}`), stop);
        const pending = jobAsks.get(j.id);
        if (!pending) return row;
        const card = el("div", "approval");
        card.append(el("b", "", `Job ${j.id}: ${pending.ask.label}`));
        if (pending.ask.detail) card.append(el("pre", "", pending.ask.detail));
        const acts = el("div", "acts");
        acts.append(...askButtons(pending.ask, pending.answer));
        card.append(acts);
        const wrap = el("div", "job-ask");
        wrap.append(row, card);
        return wrap;
      }),
    );
  }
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
const mainLane = lane();
const stopButton = $("stop");
/** Stops the reply on its way in the main chat; undefined when there's none to stop. */
let stopReply: (() => void) | undefined;
stopButton.addEventListener("click", () => stopReply?.());
/** A reply is on its way or queued, so a pull must not change the chat under it. */
const replying = () => mainLane.state.waiting > 0;
/** Puts a message that didn't go out back in a box, after anything already there. */
const putBack = (box: HTMLTextAreaElement, message: string) => {
  const text = (box === input ? mainQuotes : threadQuotes).restore(message);
  if (text) box.value = box.value.trim() ? `${box.value}\n\n${text}` : text;
};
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
    return ask(mainQuotes.message(input.value));
  });
});

// A sent message waits in the outbox until its reply is saved, so closing the page mid-reply doesn't lose it.
const TAB = crypto.randomUUID();
/** Held while this tab is open, so the others can tell its waiting messages from a closed tab's. */
void navigator.locks?.request(`beep-tab:${TAB}`, () => new Promise(() => {}));
/** What was back in a box is going out from it (or was cleared on purpose). */
const boxSent = (parent?: string) => {
  for (const [id, of] of inBox) if (of === parent) inBox.delete(id), dropUnsent(id);
};
/** Messages back in a box, unanswered, by outbox ID → their thread's parent. Kept until the next send, so another reload can't lose them. */
const inBox = new Map<string, string | undefined>();
function keepUnsent(text: string, files: Attachment[], parent?: string): string {
  const id = crypto.randomUUID();
  Outbox.add(localStorage, { id, text, tab: TAB, ...(parent && { parent }) });
  if (files.length) void Files.saveFiles(Outbox.filesKey(id), files).catch(() => {});
  return id;
}
function dropUnsent(id: string) {
  Outbox.drop(localStorage, id);
  void Files.forgetTurns([Outbox.filesKey(id)]).catch(() => {});
}
/** Puts messages a closed page (or a failed side thread) never got an answer to back in their box. Never sends them. */
async function giveBackUnsent(t?: T.Thread): Promise<boolean> {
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
async function ask(message: string, voice = false, signal?: AbortSignal): Promise<string | null> {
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
  if (!voice) (input.value = ""), mainQuotes.clear();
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
async function awakeWhile<R>(work: () => Promise<R>): Promise<R> {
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

// ---------- Attachments ----------

/** Thumbnails for images, a name tile for PDFs. */
function fileStrip(files: Attachment[]) {
  const strip = el("div", "files");
  for (const f of files) strip.append(fileTile(f));
  return strip;
}
function fileTile(f: Attachment) {
  if (f.type === "application/pdf") return el("div", "doc", `PDF\n${f.name}`);
  const img = el("img", "thumb") as HTMLImageElement;
  img.src = Files.dataUrl(f);
  img.alt = f.name;
  return img;
}

/** Keeps a message's files in this browser, and queues them for the GitHub repo. */
async function keepFiles(turn: LogTurn, files: Attachment[]) {
  await Files.saveFiles(turn.id, files).catch(() => setStatus("Couldn't keep the files in this browser; they were still sent."));
  for (const f of files) unsavedFiles[GH.attachmentPath(turn, f.name)] = f.data;
}

/** A composer's "+" button, paste and tray. */
function attacher(text: HTMLTextAreaElement, picker: HTMLInputElement, tray: HTMLElement, onChange: () => void, report: (msg: string) => void) {
  const files: Attachment[] = [];
  const render = () => {
    tray.hidden = !files.length;
    tray.replaceChildren(...files.map((f, i) => {
      const box = el("div", "file");
      const x = btn("", "✕");
      x.setAttribute("aria-label", `Remove ${f.name}`);
      x.addEventListener("click", () => (files.splice(i, 1), render()));
      box.append(fileTile(f), x);
      return box;
    }));
    onChange();
  };
  let adding: Promise<unknown> = Promise.resolve();
  const add = (list: Iterable<File>) => (adding = adding.then(async () => {
    for (const file of list) {
      try {
        files.push(await Files.prepare(file));
      } catch (err) {
        report(errText(err));
      }
    }
    render();
  }));
  picker.addEventListener("change", () => {
    void add([...(picker.files ?? [])]);
    picker.value = "";
  });
  text.addEventListener("paste", (e) => {
    const pasted = [...(e.clipboardData?.files ?? [])];
    if (!pasted.length) return;
    e.preventDefault();
    void add(pasted);
  });
  return {
    files,
    /** Once every picked or pasted file is in, so a quick Enter doesn't send without them. */
    ready: () => adding,
    clear: () => (files.splice(0), render()),
    restore: (back: Attachment[]) => (files.splice(0, files.length, ...back), render()),
  };
}
const mainQuotes = quoter(log, input, $("quotes"), () => sync());
const mainFiles = attacher(input, $<HTMLInputElement>("files"), $("tray"), () => sync(), setStatus);

/** Fills in a saved message's files once they're read back from IndexedDB, from the first of `keys` that has them. */
function showSavedFiles(row: HTMLElement, keys: string[]) {
  loadFirst(Files.loadFiles, keys).then((files) => files?.length && row.querySelector(".line, .bubble")!.after(fileStrip(files)), () => {});
}

// ---------- Side threads ----------

const threadPanel = $("thread");
const threadLog = $("thread-log");
const threadForm = $<HTMLFormElement>("thread-form");
const threadInput = $<HTMLTextAreaElement>("thread-input");
const threadSend = $<HTMLButtonElement>("thread-send");
const threadWrap = $<HTMLButtonElement>("thread-wrap");
const threadStatus = $("thread-status");
const threadPresence = $("thread-presence");
let openThread: T.Thread | null = null;
let threadBusy = false;
let stopThread: (() => void) | undefined;
$("thread-stop").addEventListener("click", () => stopThread?.());
const threadQuotes = quoter(threadLog, threadInput, $("thread-quotes"), () => threadSync());
const threadFiles = attacher(threadInput, $<HTMLInputElement>("thread-files"), $("thread-tray"), () => threadSync(), (m) => notify(threadStatus, m));
const threadSync = () => {
  threadInput.style.height = "auto";
  threadInput.style.height = `${threadInput.scrollHeight}px`;
  threadSend.disabled = !threadInput.value.trim() && !threadFiles.files.length && !threadQuotes.size;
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

function showThread(t: T.Thread) {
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

function closeThread() {
  threadPanel.hidden = true;
  openThread = null;
  placeAsks();
}
$("thread-close").addEventListener("click", () => (closeThread(), narrow.matches || input.focus()));

threadForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  await threadFiles.ready();
  const t = openThread;
  const message = threadQuotes.message(threadInput.value);
  const files = threadFiles.files.slice();
  if (!t || (!message && !files.length)) return;
  if (demoOn() && !Demo.demoLeft()) return showDemoEnd();
  if (missing()) return openSettings("model");
  if (demoOn()) Demo.useDemoMessage(), renderDemo();
  const conn = connection();
  threadBusy = true;
  threadStatus.textContent = "";
  threadInput.value = "";
  threadQuotes.clear();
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

const threadLane = lane();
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

/** The record a wrapped thread leaves in the main chat; a tap opens the thread. */
function recordCard(t: T.Thread, opens = true) {
  const card = btn("record");
  card.append(el("b", "", `Side thread wrapped up: ${t.title}`), t.wrap ?? "");
  if (opens) card.addEventListener("click", () => showThread(t));
  else card.disabled = true;
  return card;
}

// Voice calls: tap the mic to start, tap again to hang up. Talking over a reply stops it.
const callButton = $<HTMLButtonElement>("call");
/** A settings select for a choice setting; the element's id is the setting's name. */
const heardVocab = () => ({ ...Voice.VOCAB, ...Voice.parseVocab(config.get<string>("vocab")) });
const fixHeard = (text: string) => Voice.fixWords(text, heardVocab());
let hangUp: (() => void) | null = null;
const CALL_STATES = { loading: "getting ready…", listening: "listening…", thinking: "thinking…", speaking: "speaking…" };
function endCall() {
  hangUp?.();
  hangUp = null;
  callButton.classList.remove("pending");
  callButton.setAttribute("aria-pressed", "false");
  callButton.setAttribute("aria-label", "Start a voice call");
  // A reply on its way keeps going after hang up, just not read aloud, so its typing bubble and tool calls stay.
  if (!log.querySelector(".typing-row")) showTyping(false);
  callState.hidden = true;
  showHeard("");
  sync();
}

// What a call is hearing shows as a faint bubble at the bottom of the chat, not in the box, so nothing resizes as the
// words come in. Sending the turn swaps it for the real message.
const ghost = el("div", "row user ghost");
ghost.append(el("div", "bubble last still"));
function showHeard(text: string) {
  if (!text) return ghost.remove();
  ghost.firstElementChild!.textContent = text;
  log.querySelector(".empty")?.remove();
  if (!ghost.isConnected) log.append(ghost);
  log.scrollTop = log.scrollHeight;
}

// The mic in the box types what you say; it doesn't send.
const dictateButton = $<HTMLButtonElement>("dictate");
dictateButton.hidden = !Voice.canDictate;
let stopDictating: (() => void) | null = null;
dictateButton.addEventListener("click", () => {
  if (stopDictating) return stopDictating();
  const before = input.value.trimEnd();
  dictateButton.setAttribute("aria-pressed", "true");
  stopDictating = Voice.dictate(
    (text) => {
      input.value = before ? `${before} ${text}` : text;
      sync();
    },
    () => {
      stopDictating = null;
      dictateButton.setAttribute("aria-pressed", "false");
      input.focus();
    },
  );
});
// A message's menu: its "…" button, a long press, or a right-click on a computer.
const menu = $("menu");
const reader = $("reader");
const readerState = $("reader-state");
const readerPause = $<HTMLButtonElement>("reader-pause");
let menuText = "";
let menuBubble: HTMLElement | null = null;
let menuSource = "";
let menuRow: HTMLElement | null = null;
let reading: Voice.Reader | null = null;
let menuFrom: HTMLElement | undefined;
function openMenu(bubble: HTMLElement, x: number, y: number, from?: HTMLElement) {
  menuFrom = from;
  // Read-aloud takes the rendered text; Copy and "Branch from here" take the markdown source, so links and code survive.
  menuBubble = bubble;
  menuText = bubble.innerText;
  menuRow = bubble.closest<HTMLElement>(".row");
  menuSource = (menuRow?.dataset.key && T.turnText(chatLog, menuRow.dataset.key)) ?? menuText;
  // What was said between tool calls isn't a turn of its own, so there's nothing to branch from.
  menu.querySelector<HTMLElement>('[data-act="branch"]')!.hidden = !menuRow?.dataset.key;
  // Only the main chat's own messages, and not while a reply is on its way.
  menu.querySelector<HTMLElement>('[data-act="delete"]')!.hidden = replying() || !chatLog.some((t) => t.id === menuRow?.dataset.key);
  menu.hidden = false;
  menu.style.left = `${Math.max(8, Math.min(x, innerWidth - menu.offsetWidth - 8))}px`;
  menu.style.top = `${Math.max(8, Math.min(y, innerHeight - menu.offsetHeight - 8))}px`;
  (menu.querySelector("button") as HTMLButtonElement).focus();
}
const closeMenu = () => (menu.hidden = true);
let press: { timer: ReturnType<typeof setTimeout>; x: number; y: number } | undefined;
log.addEventListener("pointerdown", (e) => {
  const bubble = (e.target as HTMLElement).closest<HTMLElement>(".row:not(.typing-row) .bubble");
  if (!bubble || e.pointerType === "mouse" || bubble.classList.contains("picking")) return;
  press = { x: e.clientX, y: e.clientY, timer: setTimeout(() => openMenu(bubble, e.clientX, e.clientY), 500) };
});
const cancelPress = () => press && clearTimeout(press.timer);
log.addEventListener("pointerup", cancelPress);
log.addEventListener("pointercancel", cancelPress);
log.addEventListener("pointermove", (e) => press && Math.hypot(e.clientX - press.x, e.clientY - press.y) > 10 && cancelPress());
log.addEventListener("contextmenu", (e) => {
  const bubble = (e.target as HTMLElement).closest<HTMLElement>(".row:not(.typing-row) .bubble");
  if (!bubble) return;
  e.preventDefault();
  openMenu(bubble, e.clientX, e.clientY);
});
document.addEventListener("pointerdown", (e) => !menu.contains(e.target as Node) && closeMenu());
document.addEventListener("keydown", (e) => {
  if (menu.hidden) return e.key === "Escape" && narrow.matches && sidebar.classList.contains("open") ? (setSidebar(false), $("open-side").focus()) : undefined;
  if (e.key === "Escape") return closeMenu(), menuFrom?.focus();
  const step = { ArrowDown: 1, ArrowUp: -1 }[e.key];
  if (!step) return;
  e.preventDefault();
  const items = [...menu.querySelectorAll<HTMLElement>("button:not([hidden])")];
  items.at((items.indexOf(document.activeElement as HTMLElement) + step) % items.length)!.focus();
});
log.addEventListener("scroll", closeMenu);
menu.addEventListener("click", (e) => {
  const act = (e.target as HTMLElement).closest<HTMLElement>("[data-act]")?.dataset.act;
  closeMenu();
  if (act === "branch" && menuRow?.dataset.key) {
    const key = menuRow.dataset.key;
    // Opens an existing open branch off this message, or starts a new one (kept once its first reply is back).
    showThread(threads.find((t) => t.parent === key && !t.wrap) ?? T.newThread(key, menuRow.classList.contains("user") ? "user" : "assistant", menuSource));
  }
  if (act === "reply") mainQuotes.replyTo(menuBubble!);
  if (act === "copy") void navigator.clipboard.writeText(menuSource);
  const turn = act === "delete" && chatLog.find((t) => t.id === menuRow?.dataset.key);
  if (turn) {
    const repo = GH.signedIn(ghEnv) && GH.savedRepo(ghEnv) ? " Your GitHub repo still has it." : "";
    if (!confirm(`Delete this message from this browser? Beep won't see it again, and forgets the notes it made from that stretch of chat.${repo} This can't be undone.`)) return;
    forget([turn]);
    saveChat();
    renderLog();
    renderSidebar();
  }
  if (act === "read") {
    if (hangUp) endCall();
    reading = Voice.readAloud(menuText, config.get<string>("voice"), Number(config.get("speed")), config.get<string>("finish"), (s) => {
      reader.hidden = s === "done";
      readerState.textContent = s === "loading" ? "Loading the voice…" : s === "paused" ? "Paused" : "Reading aloud";
      reader.classList.toggle("paused", s === "paused");
      reader.classList.toggle("loading", s === "loading");
      readerPause.setAttribute("aria-label", s === "paused" ? "Resume" : "Pause");
      if (s === "playing" && Voice.voiceError && config.get<string>("voice") !== "builtin") setStatus(`Using this device's voice; Kokoro didn't load: ${Voice.voiceError}`);
    });
  }
});
readerPause.addEventListener("click", () => (reader.classList.contains("paused") ? reading?.resume() : reading?.pause()));
$("reader-restart").addEventListener("click", () => reading?.restart());
$("reader-stop").addEventListener("click", () => reading?.stop());

callButton.addEventListener("click", () => {
  if (hangUp) return endCall();
  if (missing()) {
    setStatus(missing());
    return openSettings("model");
  }
  // Pulses while getting ready; turns red once it's really listening.
  callButton.classList.add("pending");
  callButton.setAttribute("aria-label", "Hang up");
  let note = "";
  hangUp = Voice.startCall({
    voice: () => config.get<string>("voice"),
    speed: () => Number(config.get("speed")),
    pause: () => Number(config.get("pause")),
    finish: () => config.get<string>("finish"),
    ask: async (text, cancel) => {
      showHeard("");
      // A reply that was talked over stays whole; the note on this message says where they stopped hearing it.
      // The model and the saved turn keep what was heard, with hints on likely mishearings; the screen shows the fixes.
      text = Voice.markWords(text, heardVocab());
      const answer = await ask(note ? `${note}\n\n${text}` : text, true, cancel);
      if (answer) note = ""; // a cancelled turn goes again with the note
      return answer;
    },
    interrupted: (n) => (note = n),
    spoken: () => saveToGitHub(),
    heard: (text) => showHeard(fixHeard(text)),
    state: (s, detail) => {
      callState.textContent = detail ? `${CALL_STATES[s]} ${detail}` : CALL_STATES[s];
      callState.hidden = false;
      if (s !== "loading" && callButton.classList.contains("pending")) {
        callButton.classList.remove("pending");
        callButton.setAttribute("aria-pressed", "true");
      }
    },
  });
});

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
// ---------- Settings, live ----------

/** Which settings sync: one "this device only" box each. Keys aren't listed; they never leave this browser. */
const deviceBoxes = new Map<string, HTMLInputElement>();
$("sync-rules").replaceChildren(...SETTINGS.filter((d) => d.kind !== "secret").map((d) => {
  const row = el("label", "rule-row");
  const box = Object.assign(el("input") as HTMLInputElement, { type: "checkbox" });
  box.addEventListener("change", () => config.setDevice(d.name, box.checked));
  deviceBoxes.set(d.name, box);
  row.append(el("span", "", d.label), box, "This device only");
  return row;
}));
const renderSyncRules = () => deviceBoxes.forEach((box, name) => (box.checked = !config.syncs(name)));

// Settings changed from the shell's beep config or pulled from another device show here at once, and a change made
// here goes to the chats repo a moment later (typing in a box saves once, after the last key).
let settingsSave: ReturnType<typeof setTimeout> | undefined;
config.onChange((name, origin) => {
  const v = config.get(name);
  // The provider's fields: redrawn only when they don't already show it, so typing in a box isn't disturbed.
  const shown: Record<string, string> = { provider: providerSelect.value, [slot("key")]: keyInput.value.trim(), [slot("model")]: modelValue() };
  if (Object.hasOwn(shown, name) && shown[name] !== String(v)) {
    providerSelect.value = presetById(config.get<string>("provider")).id;
    showProvider();
  }
  if (name === "memory" || name === "remember-personal" || name === "topic-quiet" || name === "topic-archive") app.classList.contains("side-open") && renderSidebar();
  if (name === "sidebar" && !narrow.matches && app.classList.contains("side-open") !== v) setSidebar(Boolean(v));
  if (name === "muted-rules") {
    mutedRules.splice(0, mutedRules.length, ...(v as string[]));
    for (const chip of log.querySelectorAll<HTMLElement>(".rule-chip")) chip.textContent = ruleChipText(chip.dataset.rule!);
  }
  if (PERMISSION_SETTINGS[name]) {
    Object.assign(perms, permissionsOf(config));
    // A rule picked in the list is already showing; redrawing would take the focus off it.
    const active = document.activeElement;
    if (!$("tool-rules").contains(active) && !$("site-rules").contains(active)) renderRules();
    renderSpent();
  }
  deviceBoxes.get(name)?.checked !== undefined && (deviceBoxes.get(name)!.checked = !config.syncs(name));
  if (origin === "here" && config.syncs(name)) {
    clearTimeout(settingsSave);
    settingsSave = setTimeout(() => saveToGitHub(), 1500);
  }
});

renderSyncRules();
// ---------- First-run setup: three short steps that borrow Settings' own live parts ----------

const SETUP_KEY = "beep:setup-done";
const setup = $<HTMLDialogElement>("setup");
const setupBody = $("setup-body");
/** Parts of Settings moved into the current step, each with a marker where it goes back. */
const borrowed: [Element, Comment][] = [];
const borrow = (...nodes: Element[]) => nodes.map((n) => {
  const mark = new Comment();
  n.before(mark);
  borrowed.push([n, mark]);
  return n;
});
const giveBack = () => borrowed.splice(0).forEach(([n, mark]) => mark.replaceWith(n));

/** One big tappable option; picking it presses it and clears its siblings. */
function option(title: string, text: string, pressed: boolean, onPick: () => void) {
  const b = btn("choice");
  b.append(el("b", "", title), el("span", "", text));
  b.setAttribute("aria-pressed", String(pressed));
  b.addEventListener("click", () => {
    b.parentElement?.querySelectorAll(".choice").forEach((c) => c.setAttribute("aria-pressed", String(c === b)));
    onPick();
  });
  return b;
}
/** The setup's way into the demo: tagged so it reads as one, not as a third way to run Beep. */
function demoOption() {
  const b = option("Try the demo first", `No key needed: a made-up month of chats about a pottery shop, answered by Claude Haiku 5.5 on my dime. ${Demo.DEMO_MESSAGES} messages.`, false, () => void startDemo());
  b.classList.add("demo-choice");
  b.querySelector("b")!.append(" ", el("span", "demo-tag", "Demo"));
  // Today's messages already used (from this network, even in a cleared browser): the option stays, closed.
  void Demo.demoStatus().then((left) => {
    if (left !== 0) return;
    b.disabled = true;
    b.querySelector("span:not(.demo-tag)")!.textContent = "Sorry, you're out of demo messages for today. Use your own Claude key, or the free on-device model, above.";
  });
  return b;
}
const choices = (...items: HTMLElement[]) => {
  const d = el("div", "choices");
  d.append(...items);
  return d;
};

function setupStep(n: number) {
  giveBack();
  const more = el("div", "setup-more");
  const nav = el("div", "setup-nav");
  const back = n > 1 ? action("Back", () => setupStep(n - 1)) : el("span");
  // What still stops this step, if anything; Next says it instead of moving on.
  let blocker = (): string => "";
  const why = el("p", "hint setup-why");
  why.setAttribute("role", "status");
  const next = action(n < 3 ? "Next" : "Start chatting", () => {
    why.textContent = blocker();
    if (!why.textContent) return n < 3 ? setupStep(n + 1) : finishSetup();
    setupBody.querySelector<HTMLElement>(".setup-more input:not([type=hidden]), .setup-more button")?.focus();
  }, true);
  nav.append(back, next);
  const head = (title: string, text: string) => [el("p", "step", `Step ${n} of 3`), Object.assign(el("h2", "", title), { id: "setup-title" }), hint(text)];

  if (n === 1) {
    const pick = (id: string) => {
      providerSelect.value = id;
      providerSelect.dispatchEvent(new Event("change"));
      giveBack();
      more.replaceChildren(...borrow(...(id === "local" ? [$("provider-note"), $("local-row")] : [$("provider-note"), $("key-field"), $("spend-cap").closest(".set")!, $("spent")])));
    };
    const local = preset().kind === "local";
    setupBody.replaceChildren(
      ...head("How should Beep think?", "You can change any of this later in Settings."),
      choices(
        option("Claude", "The best answers. Each message and its packet go to Anthropic on your API key, paid per message.", !local, () => pick("anthropic")),
        option("On this device (LFM3)", "Free and private: a small model that runs in this browser. A one-time 1 GB download, and slower.", local, () => pick("local")),
        ...(Demo.DEMO_URL && !chatLog.length ? [demoOption()] : []),
      ),
      more, why, nav,
    );
    pick(local ? "local" : "anthropic");
    blocker = () => missing().replace(" in Settings", "");
  } else if (n === 2) {
    const signedIn = GH.signedIn(ghEnv);
    let github = signedIn;
    blocker = () => (github && !(GH.signedIn(ghEnv) && GH.savedRepo(ghEnv)) ? "Finish connecting GitHub, or pick Only in this browser." : "");
    setupBody.replaceChildren(
      ...head("Where should your chats live?", "Either way, Beep keeps everything and never compacts."),
      choices(
        option("On GitHub", "In a private repo of yours, so you can pick up on any device, and Beep can work on your repos.", signedIn, () => {
          github = true;
          renderGitHub();
          more.replaceChildren(...borrow($("gh")));
        }),
        option("Only in this browser", "Your chat history stays in this browser, and Beep gets no GitHub access.", !signedIn, () => ((github = false), giveBack(), more.replaceChildren())),
      ),
      more, why, nav,
    );
    if (signedIn) more.replaceChildren(...borrow($("gh")));
  } else {
    const personal = config.get<boolean>("remember-personal") === true;
    const parts: Node[] = [
      ...head("A few choices", "All of these are in Settings too."),
      el("p", "q", "Remember personal topics?"),
      hint("Health, religion, politics and the like. Off: it saves them only when you ask."),
      choices(
        option("No, only when I ask", "", !personal, () => config.set("remember-personal", false)),
        option("Yes", "", personal, () => config.set("remember-personal", true)),
      ),
      el("p", "q", "What can it do without asking?"),
      choices(...(Object.entries(P.PRESETS) as [string, string][]).map(([id, label]) =>
        option(label, id === "risky" ? "Asks before deleting or overwriting files, or installing packages." : id === "ask" ? "Asks before every tool call." : "Still asks before posting to GitHub as you, or loosening a setting.", config.get<string>("preset") === id, () => config.set("preset", id)))),
    ];
    if (Telemetry.configured) {
      const box = Object.assign(el("input"), { type: "checkbox", checked: telemetryBox.checked }) as HTMLInputElement;
      box.addEventListener("change", () => {
        telemetryBox.checked = box.checked;
        telemetryBox.dispatchEvent(new Event("change"));
      });
      const label = el("label", "check");
      label.append(box, " Send anonymous crash and usage reports");
      parts.push(label, hint("Never your messages, replies or files. Off sends nothing."));
    }
    setupBody.replaceChildren(...parts, nav);
  }
  next.focus();
}

function openSetup() {
  setupStep(1);
  setup.showModal();
}
function finishSetup() {
  setup.close();
}
setup.addEventListener("close", () => {
  giveBack();
  localStorage.setItem(SETUP_KEY, "1");
  keyInput.type = "password";
  input.focus();
});
$("rerun-setup").addEventListener("click", () => (settings.close(), openSetup()));

/** Demo mode: the made-up chat goes in, the banner shows, and setup closes. */
async function startDemo() {
  await logOpened;
  const { log: seeded, lookBack: lb } = Demo.demoChat();
  await seedRepo(Demo.DEMO_REPO, Demo.DEMO_FILES, "Kiln & Co: the site so far", { name: "Kiln & Co", email: "hello@kilnandco.studio" }).catch((e) => console.warn("demo repo", e));
  config.set("preset", "auto"); // The files are made up, so the demo doesn't stop to ask before editing them.
  chatLog.push(...seeded);
  R.mergeLookBack(lookBack, lb);
  saveLookBack();
  offers = rebuildLedger(chatLog, []);
  saveOffers();
  localStorage.setItem(Demo.DEMO_KEY, "1");
  saveChat();
  setup.close();
  renderLog();
  renderSidebar();
  renderDemo();
  input.value = "ok, go";
  sync();
  void Demo.demoStatus().then((left) => {
    if (left === undefined) return;
    Demo.syncDemoLeft(left);
    renderDemo();
    if (!Demo.demoLeft()) showDemoEnd();
  });
}
/** The demo's reminder: a card that rides along after the last message, so it scrolls away with the chat. */
const demoCard = el("section", "demo-card");
demoCard.setAttribute("aria-label", "About this demo");
{
  const tries = el("div", "demo-tries");
  for (const s of Demo.SUGGESTIONS) {
    const b = btn("demo-try");
    b.append(el("b", "", s.prompt), el("span", "", s.shows));
    b.addEventListener("click", () => ((input.value = s.prompt), sync(), input.focus()));
    tries.append(b);
  }
  demoCard.append(
    el("div", "demo-head"),
    demoAbout(el("p", "demo-about", "A made-up month of chats about a pottery shop and its little site, which it can edit. It runs on Claude Haiku 5.5 instead of Opus, because I'm paying for everyone's demo out of my own pocket. Haiku works well with Beep, but it's still Haiku and does Haiku things, so expect more slips than Beep on Opus. Give it (and me) a little grace :) Thank you! Enjoy, and let me know if you like it!")),
    el("p", "demo-hint", "Try one, then open the packet under your message to see what Beep sent:"),
    tries,
    feedbackForm(),
  );
}
/** After the first demo message the about text folds to one line; a tap opens it again. */
function demoAbout(p: HTMLElement): HTMLElement {
  p.tabIndex = 0;
  p.setAttribute("role", "button");
  const toggle = () => {
    p.classList.toggle("open");
    p.setAttribute("aria-expanded", String(p.classList.contains("open")));
  };
  p.addEventListener("click", toggle);
  p.addEventListener("keydown", (e) => (e.key === "Enter" || e.key === " ") && (e.preventDefault(), toggle()));
  return p;
}
/** "Leave feedback": a button that opens a rating, a note and an optional contact, sent to the demo worker. */
function feedbackForm(opened = false): HTMLElement {
  const box = el("div", "feedback");
  const open = btn("feedback-open", "Leave feedback");
  box.append(open);
  open.addEventListener("click", (e) => {
    let rating = "";
    const ratings = el("div", "feedback-ratings");
    ratings.setAttribute("role", "group");
    ratings.setAttribute("aria-label", "How was it?");
    for (const [value, label] of [["love", "😍 Love it"], ["like", "🙂 Like it"], ["meh", "😐 Meh"], ["nope", "👎 Not for me"]]) {
      const b = btn("feedback-rating", label);
      b.setAttribute("aria-pressed", "false");
      b.addEventListener("click", () => {
        rating = rating === value ? "" : value!;
        for (const o of ratings.children) o.setAttribute("aria-pressed", String(o === b && rating !== ""));
      });
      ratings.append(b);
    }
    const text = Object.assign(el("textarea", "") as HTMLTextAreaElement, { rows: 3, maxLength: 2000, placeholder: "What worked? What didn't? Anything Haiku got wrong?" });
    text.setAttribute("aria-label", "Your feedback");
    const contact = Object.assign(el("input", "") as HTMLInputElement, { type: "text", maxLength: 200, placeholder: "Email or @handle, if you'd like a reply (optional)" });
    contact.setAttribute("aria-label", "How to reach you (optional)");
    const status = el("span", "feedback-status");
    status.setAttribute("role", "status");
    const send = btn("primary", "Send");
    const cancel = btn("", "Cancel");
    cancel.addEventListener("click", () => box.replaceChildren(open));
    send.addEventListener("click", async () => {
      if (!rating && !text.value.trim()) return void (status.textContent = "Pick a rating or write something first.");
      send.disabled = true;
      status.textContent = "Sending…";
      const body = { rating: rating || undefined, text: text.value, contact: contact.value, used: Demo.DEMO_MESSAGES - Demo.demoLeft(), version: typeof __BEEP_VERSION__ === "string" ? __BEEP_VERSION__ : "" };
      const res = await fetch(Demo.FEEDBACK_URL!, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).catch(() => undefined);
      if (res?.ok) return box.replaceChildren(el("p", "feedback-thanks", "Got it, thank you! I read every one of these."));
      send.disabled = false;
      status.textContent = ((await res?.json().catch(() => undefined)) as { error?: string } | undefined)?.error ?? "That didn't send. Try again in a bit?";
    });
    const acts = el("div", "acts");
    acts.append(send, cancel, status);
    box.replaceChildren(ratings, text, contact, acts);
    // Opened by a tap, typing starts; opened on its own (the end card), no keyboard pops up.
    if (e.isTrusted) text.focus();
  });
  if (opened) open.click();
  return box;
}
// Every path that adds to the log appends, so the card just moves back to the end after each change.
let demoCardShown = false;
new MutationObserver(() => demoCardShown && log.lastElementChild !== demoCard && log.append(demoCard)).observe(log, { childList: true });
function renderDemo() {
  $("leave-demo").hidden = !demoOn();
  const left = Demo.demoLeft();
  // Used up, the end card says the rest.
  demoCardShown = demoOn() && left > 0;
  if (!demoCardShown) return demoCard.remove();
  const about = demoCard.querySelector<HTMLElement>(".demo-about")!;
  const folded = left < Demo.DEMO_MESSAGES;
  about.classList.toggle("folded", folded);
  if (folded) about.setAttribute("aria-expanded", String(about.classList.contains("open")));
  else about.removeAttribute("aria-expanded");
  const meter = el("span", "demo-meter");
  meter.setAttribute("aria-hidden", "true");
  for (let i = 0; i < Demo.DEMO_MESSAGES; i++) meter.append(el("i", i < left ? "on" : ""));
  demoCard.firstElementChild!.replaceChildren(el("span", "demo-tag", "Demo"), el("span", "demo-model", "Claude Haiku 5.5"), meter, el("span", "demo-left", `${left} of ${Demo.DEMO_MESSAGES} messages left`));
  // Reading at the bottom stays at the bottom, so the card shows; scrolled up stays put.
  const pinned = log.scrollHeight - log.scrollTop - log.clientHeight < 40;
  log.append(demoCard);
  if (pinned) log.scrollTop = log.scrollHeight;
}
/** Ends the demo: the made-up chat and its files go, and setup starts over. */
async function leaveDemo() {
  await logOpened;
  forget([...chatLog]);
  // The chat, packets and ledger all live in this one IndexedDB store; awaited, so the reload can't beat it.
  await Files.clearFiles().catch(() => {});
  await clearFiles().catch(() => {});
  for (const k of Object.keys(localStorage)) if (k.startsWith("beep:") && k !== Telemetry.TELEMETRY_KEY) localStorage.removeItem(k);
  location.reload();
}
$("leave-demo").addEventListener("click", () => confirm("Leave the demo? This deletes the made-up chat and starts setup.") && void leaveDemo());
/** The demo's last word, once its messages are used up: a card in the chat like a permission ask, not an error. */
function showDemoEnd() {
  // The end card says it all: the demo card and the refusal's error line go.
  renderDemo();
  setStatus("");
  if (log.querySelector(".demo-end")) return log.querySelector(".demo-end")!.scrollIntoView({ block: "center" });
  const card = el("div", "approval demo-end");
  card.setAttribute("role", "status");
  const acts = el("div", "acts");
  const own = btn("primary", "Use my own key or a local model");
  own.addEventListener("click", () => void leaveDemo());
  const star = Object.assign(el("a", "", "Star it on GitHub"), { href: "https://github.com/KealJones/beep", target: "_blank", rel: "noopener" });
  acts.append(own, star);
  card.append(
    el("b", "", "That's the demo!"),
    el("p", "", "Thanks for trying Beep. Sorry to cut you off, but inference is expensive af. If you liked it, star it on GitHub and give me a job at Anthropic."),
    el("p", "", "To keep going, use your own Claude API key or a free model that runs right on this device. That clears this made-up chat and starts setup."),
    acts,
    feedbackForm(true),
  );
  log.append(card);
  card.scrollIntoView({ behavior: "smooth", block: "end" });
}
declare const __BEEP_VERSION__: string;
$("version").textContent = typeof __BEEP_VERSION__ === "string" ? `v${__BEEP_VERSION__}` : "";

renderRules();
renderSpent();
sync();
void logOpened.then(async () => {
  // The page a reload replaced can hold its lock a moment longer; another tab still waiting for a reply keeps it.
  const gone = AbortSignal.timeout(2000);
  await Promise.all(Outbox.tabs(localStorage).map((t) => navigator.locks?.request(`beep-tab:${t}`, { signal: gone }, () => {}).catch(() => {})));
  return giveBackUnsent();
}).then((back) => {
  if (status.textContent) return;
  if (back) setStatus("Beep hadn't answered when the page closed, so here's your message again.", true);
  else if (Outbox.threadsWaiting(localStorage)) setStatus("A side thread's message wasn't answered. Open that thread to get it back.");
});
renderLog();
renderDemo();
renderGitHub();
if (GH.signedIn(ghEnv) && !GH.savedRepo(ghEnv)) setUpRepo();
saveToGitHub(); // Anything a failed save left behind, after pulling what other browsers saved.
document.addEventListener("visibilitychange", () => document.visibilityState === "visible" && saveToGitHub());
setSidebar(!narrow.matches && config.get<boolean>("sidebar"));
// First visit: the setup steps; after that, Settings whenever something is still missing (a used-up demo only says so).
if (missing() && !localStorage.getItem(SETUP_KEY)) openSetup();
else if (demoOn() && !Demo.demoLeft()) showDemoEnd();
else if (missing()) openSettings("model");
else input.focus();
