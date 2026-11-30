// The page: a texting-style chat, a settings dialog, and a sidebar for topics and your data.

import { compareCost, MINUTE, priceOf, searchResults, topicTree, WELCOME, type CostTurn, type Session, type TopicArea, type TopicMark, type TopicThread } from "@beep/core";
import { attachedNote, dayLabel, MODELS, PROFILE, sendTurn, trimSteps, type Ask, type Attachment, type Step } from "./chat.ts";
import * as Files from "./files.ts";
import * as P from "./permissions.ts";
import * as T from "./threads.ts";
import { extractRules } from "@beep/core";
import * as Voice from "./voice.ts";
import * as GH from "./github.ts";
import { clearFiles, FILES_KEY, homeFiles, replaceHome, warmShell } from "./tools.ts";
import { badge, cleanTopics, dayName, digHits, lastSentAt, markSession, markThread, rememberWildcard, threadPage, topicSettings, visibleTopics, welcomeFor, welcomeHours } from "./topics.ts";
import { loadEmbedder } from "./embedder.ts";
import type { Embed } from "@beep/core";

// The evals' embedding veto runs here too. Loading starts now; a send waits for it, and a failed load is retried next send.
let embedReady: Promise<Embed | undefined> | null = null;
const embedder = () =>
  (embedReady ??= loadEmbedder(PROFILE).catch((err) => {
    embedReady = null;
    throw new Error(`Couldn't load the search model: ${err instanceof Error ? err.message : err}`);
  }));
// The sidebar merges look-alike topic names with it once it's here, so opening the sidebar never waits.
let embedLoaded: Embed | undefined;
embedder().then((e) => {
  embedLoaded = e;
  if (app.classList.contains("side-open")) renderSidebar();
}, () => {});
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

// History and threads stay in localStorage (it caps out around 5 MB); packets live in IndexedDB (see loadPackets).
const load = <T>(key: string, fallback: T): T => {
  try {
    return JSON.parse(localStorage.getItem(key) ?? "null") ?? fallback;
  } catch {
    return fallback;
  }
};
const saveChat = () => {
  try {
    localStorage.setItem("beep:history", JSON.stringify(history));
    localStorage.setItem("beep:threads", JSON.stringify(threads));
  } catch {
    setStatus("Couldn't save to this browser's storage. Export your chat so nothing is lost.");
  }
  // Packets go to IndexedDB, and only once the saved ones are in, so an early save can't write over them.
  if (packetsReady)
    Files.savePackets(packets).then(
      () => localStorage.removeItem("beep:packets"),
      () => setStatus("Couldn't save packets to this browser's storage. Export your chat so nothing is lost."),
    );
};
let packetsReady = false;

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const app = document.querySelector<HTMLElement>(".app")!;
const log = $("log");
const form = $<HTMLFormElement>("form");
const input = $<HTMLTextAreaElement>("input");
const send = $<HTMLButtonElement>("send");
const status = $("status");
const presence = $("presence");
const keyInput = $<HTMLInputElement>("key");
const modelSelect = $<HTMLSelectElement>("model");
const settings = $<HTMLDialogElement>("settings");
const sidebar = $("sidebar");
const scrim = $("scrim");
const search = $<HTMLInputElement>("search");

const history: Session[] = load("beep:history", []);
// Packets from before they moved to IndexedDB come from localStorage once; loadPackets merges them in and clears it.
const packets: Packets = load("beep:packets", {});
const packetsLoaded = Files.loadPackets<Packets>()
  .then((saved) => {
    // What this page already has (old localStorage packets, a pull, a reply) is newer than what was saved.
    for (const [k, v] of Object.entries(saved ?? {})) packets[k] ??= v;
  })
  .catch(() => setStatus("Couldn't read packets from this browser's storage; older packets may not show."))
  .finally(() => {
    packetsReady = true;
    saveChat();
    renderLog();
  });
const threads: T.Thread[] = load("beep:threads", []);
const perms: P.Permissions = { ...P.DEFAULT_PERMISSIONS, ...load<Partial<P.Permissions>>("beep:permissions", {}) };
// shortcut: undone rules live in this browser only; sync them with the chat if undo on one device should hold on all.
const mutedRules: string[] = load("beep:muted-rules", []);
const saveMuted = () => localStorage.setItem("beep:muted-rules", JSON.stringify(mutedRules));
// shortcut: like undone rules, topics marked done or reopened in the sidebar live in this browser only.
let topicMarks: TopicMark[] = load("beep:topic-marks", []);
const savePerms = () => localStorage.setItem("beep:permissions", JSON.stringify(perms));
const spendLog: P.Spend[] = load<P.Spend[]>("beep:spend", []).filter((s) => Date.now() - s.at < 3_600_000);
const spend = { log: spendLog, record: (s: P.Spend) => (spendLog.push(s), localStorage.setItem("beep:spend", JSON.stringify(spendLog)), renderSpent()) };
/** Attached files not in the GitHub repo yet, path → base64. shortcut: kept for this page only; a reload before a save leaves them out of the repo (they stay in this browser). */
const unsavedFiles: Record<string, string> = {};
/** The marker a saved turn carries for its files (see attachedNote). */
const ATTACHED = /\n\n\[Attached: [^\]]*\]$/;
const keyOf = (sessionId: string, turn: number) => `${sessionId}#${turn}`;

// ---------- Settings ----------

keyInput.value = localStorage.getItem("beep:key") ?? "";
keyInput.addEventListener("input", () => localStorage.setItem("beep:key", keyInput.value.trim()));
for (const m of MODELS) modelSelect.add(new Option(m, m));
modelSelect.value = localStorage.getItem("beep:model") ?? MODELS[0]!;
modelSelect.addEventListener("change", () => localStorage.setItem("beep:model", modelSelect.value));
const rawSelect = $<HTMLSelectElement>("raw-turns");
for (let n = 0; n <= PROFILE.rawTurns; n++) rawSelect.append(new Option(n === PROFILE.rawTurns ? `${n} (default)` : String(n), String(n)));
rawSelect.value = localStorage.getItem("beep:raw-turns") ?? String(PROFILE.rawTurns);
rawSelect.addEventListener("change", () => localStorage.setItem("beep:raw-turns", rawSelect.value));
// When topics go quiet and get archived (core's topicTree), counted in days since a topic last came up.
for (const [id, days, fallback] of [["topic-quiet", [3, 7, 14], topicSettings(localStorage).quietDays], ["topic-archive", [14, 30, 60, 90], topicSettings(localStorage).archiveDays]] as const) {
  const sel = $<HTMLSelectElement>(id);
  for (const n of new Set([...days, fallback])) sel.append(new Option(`${n} days`, String(n)));
  sel.value = String(fallback);
  sel.addEventListener("change", () => {
    localStorage.setItem(`beep:${id}`, sel.value);
    if (app.classList.contains("side-open")) renderSidebar();
  });
}

// The welcome back: hours since the last message before the next one gets a catch-up note (core's welcomeBack).
{
  const sel = $<HTMLSelectElement>("welcome-hours");
  const saved = welcomeHours(localStorage);
  for (const n of new Set([4, WELCOME.gapHours, 12, 24, saved])) if (n) sel.append(new Option(`${n} hours${n === WELCOME.gapHours ? " (default)" : ""}`, String(n)));
  sel.append(new Option("Never", "0"));
  sel.value = String(saved);
  sel.addEventListener("change", () => localStorage.setItem("beep:welcome-hours", sel.value));
}

// Permissions: a preset, per-tool and per-site overrides, and the hourly spending cap.
const RULES: Record<P.Rule, string> = { allow: "Allow", ask: "Ask", deny: "Block" };
const ruleSelect = (value: string, withDefault: boolean) => {
  const sel = document.createElement("select");
  if (withDefault) sel.add(new Option("Like the preset", ""));
  for (const [v, label] of Object.entries(RULES)) sel.add(new Option(label, v));
  sel.value = value;
  return sel;
};
const presetSelect = $<HTMLSelectElement>("preset");
for (const [v, label] of Object.entries(P.PRESETS)) presetSelect.add(new Option(label, v));
presetSelect.value = perms.preset;
presetSelect.addEventListener("change", () => ((perms.preset = presetSelect.value as P.Preset), savePerms()));
const capInput = $<HTMLInputElement>("cap");
capInput.value = String(perms.capPerHour);
capInput.addEventListener("change", () => {
  const v = Number(capInput.value);
  if (Number.isFinite(v) && v >= 0) (perms.capPerHour = v), savePerms();
  capInput.value = String(perms.capPerHour);
  renderSpent();
});
function renderSpent() {
  $("spent").textContent = `Spent in the last hour: $${P.spentLastHour(spendLog).toFixed(2)} of $${perms.capPerHour}. Turns stop at the cap, whatever the preset.`;
}
function renderRules() {
  $("tool-rules").replaceChildren(...Object.entries(P.TOOL_NAMES).map(([tool, name]) => {
    const row = el("label", "rule-row");
    const sel = ruleSelect(perms.tools[tool] ?? "", true);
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

/** Shows an ask as a card in a chat log and waits for a tap. "Always" saves the rule, so it's not asked again. A cancelled turn counts as "Don't". */
const approver = (where: HTMLElement, signal?: AbortSignal) => (ask: Ask) =>
  new Promise<boolean>((resolve) => {
    const row = el("div", "row assistant");
    const card = el("div", "approval");
    card.append(el("b", "", ask.label));
    if (ask.detail) card.append(el("pre", "", ask.detail));
    const acts = el("div", "acts");
    const choose = (ok: boolean, always = false) => {
      if (always) {
        // A GitHub write remembers only its own grant (one repo + branch or action), never the whole rule.
        if (ask.grant) perms.grants = [...new Set([...(perms.grants ?? []), ask.grant])];
        else if (ask.site) perms.sites[ask.site] = "allow";
        else perms.tools[ask.tool] = "allow";
        savePerms();
        renderRules();
      }
      acts.replaceWith(el("div", "done", ok ? (always ? `Allowed, and won't ask again for ${ask.grant ?? ask.site ?? P.TOOL_NAMES[ask.tool] ?? ask.tool}.` : "Allowed.") : "Not allowed."));
      resolve(ok);
    };
    const yes = action("Allow", () => choose(true), true);
    acts.append(yes);
    if (!ask.fresh) acts.append(action(ask.site ? `Always allow ${ask.site}` : "Always allow", () => choose(true, true)));
    acts.append(action("Don't", () => choose(false)));
    card.append(acts);
    row.append(card);
    where.append(row);
    where.scrollTop = where.scrollHeight;
    yes.focus();
    signal?.addEventListener("abort", () => acts.isConnected && choose(false), { once: true });
  });
$("show-key").addEventListener("click", (e) => {
  const show = keyInput.type === "password";
  keyInput.type = show ? "text" : "password";
  (e.currentTarget as HTMLElement).textContent = show ? "Hide" : "Show";
  (e.currentTarget as HTMLElement).setAttribute("aria-pressed", String(show));
});
$("open-settings").addEventListener("click", () => settings.showModal());
settings.addEventListener("close", () => {
  keyInput.type = "password";
  input.focus();
});

// ---------- Save to GitHub: the same steps as Squiggle's setup ----------

const ghEnv: GH.Env = { store: localStorage };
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
  if (!GH.signedIn(ghEnv)) return ghBox.replaceChildren(hint(note || "Keep a copy of every message, packet and tool call in a private repo of yours."), actions(action("Sign in with GitHub", signIn, true)));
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
      show(hint("Give the GitHub app access to your repos. This continues on its own when you come back."), actions(away("Give access on GitHub", GH.INSTALL_URL, true), action("I did it", setUpRepo)));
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
      if (shown[active]) return connect(shown[active]);
      if (shown.length === 1 && shown[0].toLowerCase() !== typed.toLowerCase()) return connect(shown[0]);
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
let ghQueue: Promise<unknown> = packetsLoaded;
/** Threads with each turn's whole tool records in place of the trimmed copies they keep here. */
async function withFullSteps(list: T.Thread[]): Promise<T.Thread[]> {
  return Promise.all(
    list.map(async (t) => {
      if (!t.steps) return t;
      const steps: Record<number, Step[]> = {};
      for (const [i, s] of Object.entries(t.steps)) steps[Number(i)] = (await Files.loadSteps(`${t.id}#${i}`).catch(() => undefined)) ?? s;
      return { ...t, steps };
    }),
  );
}

function saveToGitHub(loud = false) {
  if (!GH.signedIn(ghEnv) || !GH.savedRepo(ghEnv)) return;
  if (loud) renderGitHub("Saving…");
  ghQueue = ghQueue.then(async () => {
    try {
      const sending = { ...unsavedFiles };
      // Side threads go up whole as one file whenever they've changed since the last save.
      // Changes are spotted on the trimmed copy kept here; what goes up carries the whole tool records.
      const threadsJson = JSON.stringify(threads, null, 2);
      if (threads.length && threadsJson !== localStorage.getItem("beep:threads-saved")) sending["threads.json"] = Files.toBase64(new TextEncoder().encode(JSON.stringify(await withFullSteps(threads), null, 2) + "\n"));
      // Turns saved from another browser come in first, so this save never writes over them.
      if (!replying() && (await GH.pull(ghEnv, history, packets, () => !replying(), (k, s) => void Files.saveSteps(k, s).catch(() => {})))) {
        saveChat();
        renderLog();
        renderSidebar();
      }
      const full: Record<string, Step[]> = {};
      for (const k of GH.unsyncedKeys(ghEnv, history)) {
        for (const key of [k, `${k}:prefetch`]) {
          const steps = await Files.loadSteps(key).catch(() => undefined);
          if (steps) full[key] = steps;
        }
      }
      await GH.sync(ghEnv, history, packets, new Date(), sending, full);
      for (const k of Object.keys(sending)) delete unsavedFiles[k];
      if (sending["threads.json"]) localStorage.setItem("beep:threads-saved", threadsJson);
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
  if (!narrow.matches) localStorage.setItem("beep:sidebar", open ? "1" : "");
  if (open) renderSidebar();
}
$("open-side").addEventListener("click", () => setSidebar(!app.classList.contains("side-open")));
$("close-side").addEventListener("click", () => setSidebar(false));
scrim.addEventListener("click", () => setSidebar(false));

for (const tab of ["topics", "data"]) {
  $(`tab-${tab}`).addEventListener("click", () => {
    for (const t of ["topics", "data"]) {
      $(`tab-${t}`).setAttribute("aria-selected", String(t === tab));
      $(`panel-${t}`).hidden = t !== tab;
    }
  });
}

function renderSidebar() {
  renderTopics();
  renderResults();

  // Data
  const messages = history.reduce((n, s) => n + s.turns.length, 0);
  // shortcut: counts localStorage only, not the shell's files and clones in IndexedDB; add navigator.storage.estimate() if that matters.
  const bytes = ["beep:history", "beep:packets", FILES_KEY].reduce((n, k) => n + (localStorage.getItem(k)?.length ?? 0), 0);
  $("stats").replaceChildren(stat(messages, "messages"), stat(history.length, "days"), stat(`${bytes ? Math.max(1, Math.round(bytes / 1024)) : 0} KB`, "stored"));
  renderCost();
  $("days").replaceChildren(...[...history].reverse().map((s) => {
    const li = el("li");
    const go = btn("go", dayName(s.id));
    go.append(el("small", "", ` · ${s.turns.length} messages`));
    go.addEventListener("click", () => jumpTo(keyOf(s.id, 0)));
    const del = btn("icon");
    del.setAttribute("aria-label", `Delete ${dayName(s.id)}`);
    del.innerHTML = `<svg viewBox="0 0 24 24"><path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/></svg>`;
    del.addEventListener("click", () => {
      if (!confirm(`Delete everything from ${dayName(s.id)}? This can't be undone.`)) return;
      history.splice(history.indexOf(s), 1);
      GH.skipDays(ghEnv, [s.id]);
      for (const k of Object.keys(packets)) if (k.startsWith(`${s.id}#`)) delete packets[k];
      saveChat();
      GH.resend(ghEnv);
      renderLog();
      renderSidebar();
    });
    li.append(go, del);
    return li;
  }));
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
const topicSessions = () => [...history, ...T.threadSessions(threads)];
const currentTree = (sessions = topicSessions()) => topicTree(sessions, { embed: embedLoaded, marks: topicMarks, now: Date.now(), settings: topicSettings(localStorage) });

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
    topicMarks = markThread(topicMarks, area, t, !t.done, now.getTime(), markSession(history, now));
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

function threadPageNodes(area: TopicArea, thread: TopicThread, sessions: typeof history): Node[] {
  const page = threadPage(area, thread, sessions);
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
  const turns: CostTurn[] = history.flatMap((s) =>
    s.turns.flatMap((t, i) => {
      if (t.role !== "user") return [];
      const p = packets[keyOf(s.id, i)];
      return [{ model: p?.model, message: t.content, answer: s.turns[i + 1]?.content, context: p?.context, calls: p?.calls }];
    }),
  );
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
  const sessionId = key.slice(0, key.lastIndexOf("#"));
  const side = threads.find((t) => T.threadSessions([t])[0]?.id === sessionId);
  if (!side) return jumpTo(key);
  if (narrow.matches) setSidebar(false);
  showThread(side);
}

function jumpTo(key: string) {
  const row = log.querySelector<HTMLElement>(`[data-key="${CSS.escape(key)}"]`);
  if (!row) return;
  if (narrow.matches) setSidebar(false);
  row.scrollIntoView({ behavior: "smooth", block: "center" });
  row.classList.add("flash");
  setTimeout(() => row.classList.remove("flash"), 1600);
}

$("export").addEventListener("click", async () => {
  const files = await homeFiles().catch(() => ({}));
  const blob = new Blob([JSON.stringify({ history, packets, files }, null, 2)], { type: "application/json" });
  const a = el("a") as HTMLAnchorElement;
  a.href = URL.createObjectURL(blob);
  a.download = `beep-${new Date().toISOString().slice(0, 10)}.json`;
  a.click();
  URL.revokeObjectURL(a.href);
});

$<HTMLInputElement>("import").addEventListener("change", async (e) => {
  const file = (e.target as HTMLInputElement).files?.[0];
  (e.target as HTMLInputElement).value = "";
  if (!file) return;
  try {
    const data = JSON.parse(await file.text());
    // Only the shape the chat reads gets in; anything else is refused.
    const ok =
      Array.isArray(data?.history) &&
      data.history.every((s: Session) => typeof s?.id === "string" && Array.isArray(s.turns) && s.turns.every((t) => (t?.role === "user" || t?.role === "assistant") && typeof t.content === "string"));
    if (!ok) throw new Error("That file isn't a Beep export.");
    if (history.length && !confirm("Replace the chat in this browser with the imported one?")) return;
    cleanTopics(data.history);
    history.splice(0, history.length, ...data.history);
    for (const k of Object.keys(packets)) delete packets[k];
    Object.assign(packets, typeof data.packets === "object" && data.packets ? data.packets : {});
    const files = data.files && typeof data.files === "object" ? Object.entries(data.files).filter(([p, c]) => p.startsWith("/home/") && typeof c === "string") : [];
    await replaceHome(Object.fromEntries(files) as Record<string, string>);
    saveChat();
    GH.resend(ghEnv);
    saveToGitHub();
    renderLog();
    renderSidebar();
  } catch (err) {
    alert(err instanceof Error ? err.message : String(err));
  }
});

$("clear").addEventListener("click", async () => {
  if (!confirm("Delete the whole chat and its files (and the shell's git clones) from this browser? This can't be undone. Export first if you want a copy.")) return;
  GH.skipDays(ghEnv, history.map((s) => s.id));
  history.length = 0;
  localStorage.removeItem(FILES_KEY);
  await clearFiles().catch((e) => alert(`The shell's files couldn't be deleted: ${e?.message ?? e}`));
  for (const k of Object.keys(packets)) delete packets[k];
  saveChat();
  GH.resend(ghEnv);
  renderLog();
  renderSidebar();
});

// ---------- Chat ----------

function el(tag: string, className = "", text = "") {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

const btn = (className = "", text = "") => Object.assign(el("button", className, text), { type: "button" }) as HTMLButtonElement;

/** Plain text with **bold** and `code`, built as DOM so nothing in a message can inject markup. */
function richText(text: string) {
  const frag = document.createDocumentFragment();
  for (const part of text.split(/(\*\*[^*\n]+\*\*|`[^`\n]+`)/)) {
    if (part.startsWith("**") && part.endsWith("**") && part.length > 4) frag.append(el("strong", "", part.slice(2, -2)));
    else if (part.startsWith("`") && part.endsWith("`") && part.length > 2) frag.append(el("code", "", part.slice(1, -1)));
    else if (part) frag.append(part);
  }
  return frag;
}

let lastDay = "";
let lastRow: HTMLElement | null = null;

function addTurn(sessionId: string, turn: number, role: "user" | "assistant", content: string, animate: boolean) {
  log.querySelector(".empty")?.remove();
  if (sessionId !== lastDay) {
    log.append(el("div", "day", dayName(sessionId)));
    lastDay = sessionId;
    lastRow = null;
  }
  // Consecutive bubbles from one side group like a text thread: only the last keeps its tail.
  if (lastRow?.classList.contains(role)) lastRow.querySelector(".bubble")?.classList.remove("last");
  const row = el("div", `row ${role}`);
  row.dataset.key = keyOf(sessionId, turn);
  const bubble = el("div", `bubble last${animate ? "" : " still"}`);
  bubble.append(richText(content.replace(ATTACHED, "")));
  row.append(bubble);
  if (ATTACHED.test(content)) showSavedFiles(row, row.dataset.key);
  const packet = packets[keyOf(sessionId, role === "user" ? turn : turn - 1)];
  if (packet && role === "user") {
    const empty = "Nothing older matched, so no packet went to the model, only today's latest turns and your message.";
    const parts = peek(`<path d="M21 16V8l-9-5-9 5v8l9 5 9-5zM3.3 7L12 12l8.7-5M12 22V12"/>`, GH.packetLabel(packet), packet.text || (packet.prefetch?.length ? "" : empty));
    // The calls made for the model before it saw the message, one row each with its query and result, under the block.
    if (packet.prefetch?.length) {
      const [chip, box] = parts as [HTMLElement, HTMLElement];
      const calls = toolCalls(packet.prefetch).parts[1]!;
      if (!packet.text) box.remove();
      chip.addEventListener("click", () => (calls.hidden = chip.getAttribute("aria-expanded") !== "true"));
      row.append(chip, ...(packet.text ? [box] : []), calls);
    } else row.append(...parts);
  }
  if (packet?.steps?.length && role === "assistant") row.append(...toolCalls(packet.steps).parts);
  // A rule the packet will pin from now on says so under the message, with undo, so a stray "always" can't stick unseen.
  if (role === "user") for (const rule of extractRules(content)) row.append(ruleChip(rule));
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
}

function ruleChip(rule: string) {
  const chip = btn("replies");
  const show = () => (chip.textContent = mutedRules.includes(rule) ? "Not a standing rule · Pin it" : "Pinned as a standing rule · Undo");
  chip.addEventListener("click", () => {
    const i = mutedRules.indexOf(rule);
    if (i >= 0) mutedRules.splice(i, 1);
    else mutedRules.push(rule);
    saveMuted();
    show();
  });
  show();
  return chip;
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
  const update = (now: readonly Step[]) => {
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
  return { parts: [chip, list], update };
}

/** A small chip under a bubble that opens a monospace box. */
function peek(icon: string, label: string, text: string) {
  const chip = btn("packet-chip");
  chip.setAttribute("aria-expanded", "false");
  chip.innerHTML = `<svg viewBox="0 0 24 24">${icon}</svg>`;
  chip.append(label);
  const box = el("div", "packet", text);
  box.hidden = true;
  chip.addEventListener("click", () => {
    box.hidden = !box.hidden;
    chip.setAttribute("aria-expanded", String(!box.hidden));
  });
  return [chip, box];
}

function renderLog() {
  log.replaceChildren();
  lastDay = "";
  lastRow = null;
  if (!history.length) {
    const empty = el("div", "empty");
    empty.append(el("div", "avatar", "B"), el("h1", "", "One chat, forever"), el("p", "", "Text like you would a friend. Every reply gets a fresh packet of what matters from everything you've said, and you can peek at it under each message."));
    log.append(empty);
  }
  for (const s of history) s.turns.forEach((t, i) => addTurn(s.id, i, t.role, t.content, false));
  log.scrollTop = log.scrollHeight;
}

function setStatus(text: string) {
  status.textContent = text;
}

function showTyping(on: boolean) {
  presence.textContent = on ? "typing…" : "remembers everything";
  presence.classList.toggle("typing", on);
  log.querySelector(".typing-row")?.remove();
  if (!on) return;
  const row = el("div", "row assistant typing-row");
  const bubble = el("div", "bubble last");
  bubble.setAttribute("aria-label", "Beep is typing");
  bubble.append(el("span", "typing-dots"));
  bubble.firstElementChild!.append(el("i"), el("i"), el("i"));
  row.append(bubble);
  log.append(row);
  log.scrollTop = log.scrollHeight;
}

const sync = () => {
  const typed = !!input.value.trim() || mainFiles.files.length > 0;
  // An empty box offers a call; the first character swaps in send. A call in progress keeps its hang-up button.
  callButton.hidden = !Voice.canCall || (typed && !hangUp);
  send.hidden = !callButton.hidden;
  input.closest(".pill")!.classList.toggle("typed", typed && !hangUp);
  send.disabled = !typed;
  // Measure after the class flips: .typed adds padding, and a height taken before clearing it leaves the empty box too tall.
  input.style.height = "auto";
  input.style.height = `${input.scrollHeight}px`;
};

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
/** A reply is on its way or queued, so a pull must not change the chat under it. */
const replying = () => mainLane.state.waiting > 0;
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
  void ask(input.value.trim());
});

/** Sends one message and shows the reply. Returns the reply, or null when nothing was sent, it failed, or `signal` cancelled it. */
async function ask(message: string, voice = false, signal?: AbortSignal): Promise<string | null> {
  const files = voice ? [] : mainFiles.files.slice();
  if (!message && !files.length) return null;
  const apiKey = keyInput.value.trim();
  if (!apiKey) {
    setStatus("Add your Anthropic API key in Settings first.");
    settings.showModal();
    return null;
  }
  setStatus("");
  if (!voice) input.value = "";
  sync();
  // The message shows right away like a sent text; it's only saved once the reply is back.
  if (!voice) mainFiles.clear();
  const pending = el("div", "row user pending");
  pending.append(el("div", "bubble last", message || "(attached)"));
  if (files.length) pending.append(fileStrip(files));
  log.querySelector(".empty")?.remove();
  log.append(pending);
  log.scrollTop = log.scrollHeight;
  // A cancelled turn (a call heard more words before the reply came) leaves no bubble; the call sends it again whole.
  signal?.addEventListener("abort", () => pending.remove(), { once: true });
  return mainLane.run(() => reply(message, files, voice, apiKey, pending, signal));
}

/** The welcome back's settings for this message: the gap setting, when the last message went out, and last time's wildcard. */
async function welcomeOptions() {
  const gapHours = welcomeHours(localStorage);
  if (!gapHours) return undefined;
  await packetsLoaded; // the last message's time is in the saved packets, and in last-sent since side threads count too
  return welcomeFor(gapHours, lastSentAt(localStorage, packets), localStorage.getItem("beep:welcome-wildcard"));
}

async function reply(message: string, files: Attachment[], voice: boolean, apiKey: string, pending: HTMLElement, signal?: AbortSignal): Promise<string | null> {
  if (signal?.aborted) return null;
  if (mainLane.state.failed) {
    pending.remove();
    putBack(input, message);
    mainFiles.restore([...mainFiles.files, ...files]);
    sync();
    return null;
  }
  // A reply that just landed goes above this message, which waited below it.
  log.append(pending);
  showTyping(true);
  try {
    // Tool calls show live under the typing bubble, counting up as each starts; the header just says typing.
    const live = toolCalls([]);
    log.querySelector(".typing-row")?.append(...live.parts);
    const onStep = (steps: readonly Step[]) => {
      const pinned = log.scrollHeight - log.scrollTop - log.clientHeight < 40;
      live.update(steps);
      if (pinned) log.scrollTop = log.scrollHeight;
    };
    const model = modelSelect.value;
    const today = dayLabel(new Date());
    const result = await sendTurn(history, message, {
      apiKey, model, voice, rawTurns: Number(rawSelect.value), onStep, embed: await embedder(),
      permissions: perms, approve: approver(log, signal), spend,
      extraSessions: T.threadSessions(threads), note: T.threadsNote(threads, today),
      attachments: files, mutedRules, signal, topicMarks, topicSettings: topicSettings(localStorage), welcome: await welcomeOptions(),
    });
    // So the next welcome back brings a different older thread, or the same one again after one without.
    rememberWildcard(localStorage, result.welcome);
    localStorage.setItem("beep:last-sent", String(Date.now()));
    if (files.length) await keepFiles(keyOf(result.sessionId, result.turn), files, result.sessionId, result.turn);
    // Whole tool records go to IndexedDB (and from there to GitHub); this browser's packets keep trimmed copies.
    if (result.steps.length) await Files.saveSteps(keyOf(result.sessionId, result.turn), result.steps).catch(() => {});
    if (result.prefetch.length) await Files.saveSteps(`${keyOf(result.sessionId, result.turn)}:prefetch`, result.prefetch).catch(() => {});
    packets[keyOf(result.sessionId, result.turn)] = { text: result.packet, tokens: result.packetTokens, model, raw: result.rawTurns, ...(result.prefetch.length ? { prefetch: trimSteps(result.prefetch) } : {}), ...(result.steps.length ? { steps: trimSteps(result.steps) } : {}), calls: result.calls, context: result.context };
    saveChat();
    if (!voice) saveToGitHub(); // A call saves once the reply has been spoken.
    pending.remove();
    showTyping(false);
    addTurn(result.sessionId, result.turn, "user", message + attachedNote(files), false);
    addTurn(result.sessionId, result.turn + 1, "assistant", result.answer, true);
    log.scrollTop = log.scrollHeight;
    if (app.classList.contains("side-open")) renderSidebar();
    return result.answer;
  } catch (err) {
    pending.remove();
    showTyping(false);
    if (signal?.aborted) return null;
    // Put the message and its files back so nothing is lost.
    mainLane.state.failed = true;
    putBack(input, message);
    mainFiles.restore([...mainFiles.files, ...files]);
    setStatus(err instanceof Error ? err.message : String(err));
    return null;
  } finally {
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
async function keepFiles(key: string, files: Attachment[], sessionId: string, turn: number) {
  await Files.saveFiles(key, files).catch(() => setStatus("Couldn't keep the files in this browser; they were still sent."));
  for (const f of files) unsavedFiles[GH.attachmentPath(sessionId, turn, f.name)] = f.data;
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
  const add = async (list: Iterable<File>) => {
    for (const file of list) {
      try {
        files.push(await Files.prepare(file));
      } catch (err) {
        report(errText(err));
      }
    }
    render();
  };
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
    clear: () => (files.splice(0), render()),
    restore: (back: Attachment[]) => (files.splice(0, files.length, ...back), render()),
  };
}
const mainFiles = attacher(input, $<HTMLInputElement>("files"), $("tray"), () => sync(), setStatus);

/** Fills in a saved message's files once they're read back from IndexedDB. */
function showSavedFiles(row: HTMLElement, key: string) {
  Files.loadFiles(key).then((files) => files?.length && row.querySelector(".bubble")!.after(fileStrip(files)), () => {});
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
const threadFiles = attacher(threadInput, $<HTMLInputElement>("thread-files"), $("thread-tray"), () => threadSync(), (m) => (threadStatus.textContent = m));
const threadSync = () => {
  threadInput.style.height = "auto";
  threadInput.style.height = `${threadInput.scrollHeight}px`;
  threadSend.disabled = !threadInput.value.trim() && !threadFiles.files.length;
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
  parent.append(el("b", "", t.parentRole === "user" ? "You said" : "Beep said"), t.parentText);
  threadLog.append(parent);
  t.turns.forEach((turn, i) => addThreadTurn(t, i, false));
  if (t.wrap) threadLog.append(recordCard(t, false));
  threadLog.scrollTop = threadLog.scrollHeight;
  threadSync();
  threadInput.focus();
}

function addThreadTurn(t: T.Thread, i: number, animate: boolean) {
  const turn = t.turns[i]!;
  const row = el("div", `row ${turn.role}`);
  const bubble = el("div", `bubble last${animate ? "" : " still"}`);
  bubble.append(richText(turn.content.replace(ATTACHED, "")));
  row.append(bubble);
  if (ATTACHED.test(turn.content)) showSavedFiles(row, `${t.id}#${i}`);
  const steps = turn.role === "assistant" ? t.steps?.[i - 1] : undefined;
  if (steps?.length) row.append(...toolCalls(steps).parts);
  threadLog.append(row);
}

function closeThread() {
  threadPanel.hidden = true;
  openThread = null;
}
$("thread-close").addEventListener("click", closeThread);

threadForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const t = openThread;
  const message = threadInput.value.trim();
  const files = threadFiles.files.slice();
  if (!t || (!message && !files.length)) return;
  const apiKey = keyInput.value.trim();
  if (!apiKey) return settings.showModal();
  threadBusy = true;
  threadStatus.textContent = "";
  threadInput.value = "";
  threadFiles.clear();
  threadSync();
  const pending = el("div", "row user pending");
  pending.append(el("div", "bubble last", message || "(attached)"));
  if (files.length) pending.append(fileStrip(files));
  threadLog.append(pending);
  threadLog.scrollTop = threadLog.scrollHeight;
  await threadLane.run(() => threadReply(t, message, files, apiKey, pending));
});

const threadLane = lane();
async function threadReply(t: T.Thread, message: string, files: Attachment[], apiKey: string, pending: HTMLElement) {
  const shown = () => openThread === t;
  if (threadLane.state.failed) {
    pending.remove();
    if (shown()) putBack(threadInput, message), threadFiles.restore([...threadFiles.files, ...files]);
    return;
  }
  // Tool calls show live under the message while Beep works, the same list the finished reply keeps.
  const live = toolCalls([]);
  const liveRow = el("div", "row assistant");
  liveRow.append(...live.parts);
  if (shown()) threadLog.append(pending, liveRow), (threadPresence.textContent = "typing…");
  try {
    const wasWrapped = !!t.wrap;
    const { steps } = await T.sendThreadTurn(t, history, threads, message, {
      apiKey, model: modelSelect.value, permissions: perms, approve: approver(threadLog), spend, attachments: files, mutedRules, embed: await embedder(),
      topicMarks, topicSettings: topicSettings(localStorage),
      onStep: (steps) => live.update(steps),
    });
    localStorage.setItem("beep:last-sent", String(Date.now())); // a side thread counts as talking, for the welcome back
    if (steps.length) await Files.saveSteps(`${t.id}#${t.turns.length - 2}`, steps).catch(() => {});
    if (!threads.includes(t)) threads.push(t);
    if (files.length) {
      await Files.saveFiles(`${t.id}#${t.turns.length - 2}`, files).catch(() => {});
      for (const f of files) unsavedFiles[`attachments/threads/${t.id}/${f.name.replace(/[^\w.-]+/g, "-")}`] = f.data;
    }
    saveThreads();
    pending.remove();
    liveRow.remove();
    // The person may have opened another thread while this one waited; its log isn't on screen then.
    if (shown() && wasWrapped) showThread(t);
    else if (shown()) {
      addThreadTurn(t, t.turns.length - 2, false);
      addThreadTurn(t, t.turns.length - 1, true);
    }
    if (shown()) (threadPresence.textContent = t.title), (threadLog.scrollTop = threadLog.scrollHeight);
    renderLog();
  } catch (err) {
    threadLane.state.failed = true;
    pending.remove();
    liveRow.remove();
    if (shown()) {
      putBack(threadInput, message);
      threadFiles.restore([...threadFiles.files, ...files]);
      threadStatus.textContent = errText(err);
      threadPresence.textContent = t.title || "off one message";
    }
  } finally {
    threadBusy = threadLane.state.waiting > 1;
    threadSync();
  }
}

threadWrap.addEventListener("click", async () => {
  const t = openThread;
  if (!t?.turns.length || threadBusy) return;
  const apiKey = keyInput.value.trim();
  if (!apiKey) return settings.showModal();
  threadBusy = true;
  threadSync();
  threadPresence.textContent = "wrapping up…";
  try {
    const last = history.at(-1);
    const after = last?.turns.length ? keyOf(last.id, last.turns.length - 1) : t.parent;
    await T.wrapUp(t, after, { apiKey, model: modelSelect.value, permissions: perms, spend });
    saveThreads();
    renderLog();
    showThread(t);
    saveToGitHub();
  } catch (err) {
    threadStatus.textContent = errText(err);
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
/** A settings select, saved in this browser as beep:<id>. */
function choice(id: string, options: Record<string, string>, fallback: string) {
  const sel = $<HTMLSelectElement>(id);
  for (const [value, name] of Object.entries(options)) sel.append(new Option(name, value));
  sel.value = localStorage.getItem(`beep:${id}`) ?? fallback;
  sel.addEventListener("change", () => localStorage.setItem(`beep:${id}`, sel.value));
  return sel;
}
const voiceSelect = choice("voice", Voice.VOICES, "af_heart");
const speedSelect = choice("speed", { "0.85": "Slower", "1": "Normal", "1.2": "Faster", "1.4": "Fastest" }, "1");
const pauseSelect = choice("pause", { "0.6": "Shorter", "1": "Normal", "1.6": "Longer" }, "1");
const vocabInput = $<HTMLTextAreaElement>("vocab");
vocabInput.value = localStorage.getItem("beep:vocab") ?? "";
vocabInput.addEventListener("input", () => localStorage.setItem("beep:vocab", vocabInput.value));
/** A call's words with known mishearings fixed, the user's own list over the built-in one. */
const fixHeard = (text: string) => Voice.fixWords(text, { ...Voice.VOCAB, ...Voice.parseVocab(vocabInput.value) });
let hangUp: (() => void) | null = null;
const CALL_STATES = { loading: "getting ready…", listening: "listening…", thinking: "thinking…", speaking: "speaking…" };
function endCall() {
  hangUp?.();
  hangUp = null;
  callButton.classList.remove("pending");
  callButton.setAttribute("aria-pressed", "false");
  callButton.setAttribute("aria-label", "Start a voice call");
  showTyping(false);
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
// Long-press a message (right-click on a computer) for its menu. A "Branch from here" item can join it later.
const menu = $("menu");
const reader = $("reader");
const readerState = $("reader-state");
const readerPause = $<HTMLButtonElement>("reader-pause");
let menuText = "";
let menuRow: HTMLElement | null = null;
let reading: Voice.Reader | null = null;
function openMenu(bubble: HTMLElement, x: number, y: number) {
  menuText = bubble.innerText;
  menuRow = bubble.closest<HTMLElement>(".row");
  menu.hidden = false;
  menu.style.left = `${Math.max(8, Math.min(x, innerWidth - menu.offsetWidth - 8))}px`;
  menu.style.top = `${Math.max(8, Math.min(y, innerHeight - menu.offsetHeight - 8))}px`;
  (menu.querySelector("button") as HTMLButtonElement).focus();
}
const closeMenu = () => (menu.hidden = true);
let press: { timer: ReturnType<typeof setTimeout>; x: number; y: number } | undefined;
log.addEventListener("pointerdown", (e) => {
  const bubble = (e.target as HTMLElement).closest<HTMLElement>(".row:not(.typing-row) .bubble");
  if (!bubble || e.pointerType === "mouse") return;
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
document.addEventListener("keydown", (e) => e.key === "Escape" && closeMenu());
log.addEventListener("scroll", closeMenu);
menu.addEventListener("click", (e) => {
  const act = (e.target as HTMLElement).closest<HTMLElement>("[data-act]")?.dataset.act;
  closeMenu();
  if (act === "branch" && menuRow?.dataset.key) {
    const key = menuRow.dataset.key;
    // Opens an existing open branch off this message, or starts a new one (kept once its first reply is back).
    showThread(threads.find((t) => t.parent === key && !t.wrap) ?? T.newThread(key, menuRow.classList.contains("user") ? "user" : "assistant", menuText));
  }
  if (act === "copy") void navigator.clipboard.writeText(menuText);
  if (act === "read") {
    if (hangUp) endCall();
    reading = Voice.readAloud(menuText, voiceSelect.value, Number(speedSelect.value), (s) => {
      reader.hidden = s === "done";
      readerState.textContent = s === "loading" ? "Loading the voice…" : s === "paused" ? "Paused" : "Reading aloud";
      reader.classList.toggle("paused", s === "paused");
      reader.classList.toggle("loading", s === "loading");
      readerPause.setAttribute("aria-label", s === "paused" ? "Resume" : "Pause");
      if (s === "playing" && Voice.voiceError && voiceSelect.value !== "builtin") setStatus(`Using this device's voice; Kokoro didn't load: ${Voice.voiceError}`);
    });
  }
});
readerPause.addEventListener("click", () => (reader.classList.contains("paused") ? reading?.resume() : reading?.pause()));
$("reader-restart").addEventListener("click", () => reading?.restart());
$("reader-stop").addEventListener("click", () => reading?.stop());

callButton.addEventListener("click", () => {
  if (hangUp) return endCall();
  if (!keyInput.value.trim()) {
    setStatus("Add your Anthropic API key in Settings first.");
    return settings.showModal();
  }
  // Pulses while getting ready; turns red once it's really listening.
  callButton.classList.add("pending");
  callButton.setAttribute("aria-label", "Hang up");
  let note = "";
  hangUp = Voice.startCall({
    voice: () => voiceSelect.value,
    speed: () => Number(speedSelect.value),
    pause: () => Number(pauseSelect.value),
    ask: async (text, cancel) => {
      showHeard("");
      // A reply that was talked over stays whole; the note on this message says where they stopped hearing it.
      text = fixHeard(text);
      const answer = await ask(note ? `${note}\n\n${text}` : text, true, cancel);
      if (answer) note = ""; // a cancelled turn goes again with the note
      return answer;
    },
    interrupted: (n) => (note = n),
    spoken: () => saveToGitHub(),
    heard: (text) => showHeard(fixHeard(text)),
    state: (s, detail) => {
      presence.textContent = detail ? `${CALL_STATES[s]} ${detail}` : CALL_STATES[s];
      presence.classList.add("typing");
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
  box.addEventListener("scroll", check, { passive: true });
  new MutationObserver(check).observe(box, { childList: true, subtree: true, characterData: true });
  f.prepend(down);
}
renderRules();
renderSpent();
sync();
renderLog();
renderGitHub();
if (GH.signedIn(ghEnv) && !GH.savedRepo(ghEnv)) setUpRepo();
saveToGitHub(); // Anything a failed save left behind, after pulling what other browsers saved.
document.addEventListener("visibilitychange", () => document.visibilityState === "visible" && saveToGitHub());
setSidebar(!narrow.matches && !!localStorage.getItem("beep:sidebar"));
if (!keyInput.value) settings.showModal();
else input.focus();
