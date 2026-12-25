// Settings: the provider, key and model, permissions and spending, and which settings sync. The plain ones are drawn by
// settings-ui.ts.

import { embedModelOf, PROFILES, type Embed } from "@beep/core";
import type { Ask } from "../chat.ts";
import { presetById, PRESETS, profileOf, providerOf } from "../presets.ts";
import * as Demo from "../demo.ts";
import { downloadInWorker, hasWebGPU, localFile, localStatus, NO_WEBGPU, sizeOf } from "../local.ts";
import * as P from "../permissions.ts";
import { loadEmbedder } from "../embedder.ts";
import { settingRow } from "../settings-ui.ts";
import { PERMISSION_SETTINGS, permissionsOf, providerSetting, SETTINGS } from "../settings.ts";
import * as Telemetry from "../telemetry.ts";
import { config, demoOn, load, mutedRules, perms, vault } from "../state.ts";
import { saveToGitHub } from "../sync.ts";
import { $, app, btn, el, input, keyInput, log, modelSelect, narrow, settings } from "./dom.ts";
import { ruleChipText } from "./transcript.ts";
import { renderSidebar, setSidebar } from "./sidebar.ts";

// The evals' embedding veto runs here too. Loading starts now; a send waits for it, and a failed load is retried next send.
const embedReady = new Map<string, Promise<Embed | undefined>>();
export const embedder = () => {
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
export let embedLoaded: Embed | undefined;
/** Saves `perms` after code here changed it: each field to its setting. */
const savePerms = () => {
  const now = structuredClone(perms);
  for (const [name, field] of Object.entries(PERMISSION_SETTINGS)) config.set(name, now[field] ?? config.def(name).default);
};
const spendLog: P.Spend[] = load<P.Spend[]>("beep:spend", []).filter((s) => Date.now() - s.at < 3_600_000);
// Full storage must not throw away the reply this call paid for; the cap still counts it in this tab.
const saveSpend = () => {
  try {
    localStorage.setItem("beep:spend", JSON.stringify(spendLog));
  } catch {}
};
export const spend = { log: spendLog, record: (s: P.Spend) => (spendLog.push(s), saveSpend(), renderSpent()) };

// Provider, key and model. Each provider keeps its own key and model (settings.ts providerSetting); Claude's keep their old names.
export const providerSelect = $<HTMLSelectElement>("provider");
for (const p of PRESETS) providerSelect.add(new Option(p.name, p.id));
providerSelect.value = presetById(config.get<string>("provider")).id;
export const preset = () => presetById(providerSelect.value);
const slot = (what: "key" | "model") => providerSetting(preset().id, what);
/** A provider setting's value, or null when it was never set (or the provider has no such setting). */
const slotValue = (what: "key" | "model") => (config.defs.has(slot(what)) && config.isSet(slot(what)) ? String(config.get(slot(what))) : null);
const setSlot = (what: "key" | "model", v: string) => void (config.defs.has(slot(what)) && config.set(slot(what), v));
const modelValue = () => modelSelect.value;
const currentProfile = () => profileOf(modelValue());
/** Never more than the model's profile was tuned for. */
export const rawTurns = () => Math.min(config.isSet("raw-turns") ? config.get<number>("raw-turns") : Infinity, currentProfile().rawTurns);
/** What the model call needs, as sendTurn takes it. */
export const connection = () =>
  demoOn()
    ? { apiKey: "demo", model: Demo.DEMO_MODEL, provider: providerOf(presetById("anthropic"), "demo", Demo.DEMO_MODEL, PROFILES.claude.name), profile: PROFILES.claude, fetch: Demo.demoFetch, systemNote: Demo.DEMO_NOTE }
    : { apiKey: keyInput.value.trim(), model: modelValue(), provider: providerOf(preset(), keyInput.value.trim(), modelValue(), currentProfile().name), profile: currentProfile() };
/** Whether the on-device model's file is all in this browser; undefined until checked (a send then says if it isn't). */
let localReady: boolean | undefined;
/** What's still missing before a message can go, or "" when nothing is. */
export const missing = () =>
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
export function renderSpent() {
  $("spent").textContent = `Spent in the last hour: $${P.spentLastHour(spendLog).toFixed(2)} of $${perms.capPerHour}.`;
}
export function renderRules() {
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

/** "Always allow": saves the rule (core's shared remember, #19) and says what it now allows. */
export function remember(ask: Ask): string {
  const what = P.remember(perms, ask);
  savePerms();
  renderRules();
  return what;
}
$("show-key").addEventListener("click", (e) => {
  const show = keyInput.type === "password";
  keyInput.type = show ? "text" : "password";
  (e.currentTarget as HTMLElement).textContent = show ? "Hide" : "Show";
  (e.currentTarget as HTMLElement).setAttribute("aria-pressed", String(show));
});
// Privacy: anonymous reports, on unless turned off; the section stays hidden in a build with nowhere to send them.
export const telemetryBox = $<HTMLInputElement>("telemetry");
$("privacy").hidden = !Telemetry.configured;
telemetryBox.checked = localStorage.getItem(Telemetry.TELEMETRY_KEY) !== "off";
telemetryBox.addEventListener("change", () => localStorage.setItem(Telemetry.TELEMETRY_KEY, telemetryBox.checked ? "on" : "off"));

/** Opens Settings, at a section when one is named. A phone starts at the list of sections and shows one at a time. */
export function openSettings(section?: string) {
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
