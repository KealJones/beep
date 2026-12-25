// Every setting in one place: its name, type, default, what it does, and whether it syncs by default.
// Values live in this browser as one localStorage record. Synced ones also go to the chats repo as settings.json and
// come back on other devices, merged per setting by when each last changed. Any setting can be kept to this device.
// Keys and tokens never sync and are never printed. No DOM, so it tests in Node.

import { PROFILES, TOPIC_SETTINGS, WELCOME } from "@beep/core";
import * as P from "./permissions.ts";
import { secretKey, type Vault } from "./vault.ts";
import { VOICES } from "./voice.ts";

export const MODELS = ["claude-sonnet-5-5", "claude-opus-5-5", "claude-haiku-5-5"];

export type Kind = "choice" | "number" | "boolean" | "text" | "secret" | "rules" | "list";
export type Value = string | number | boolean | string[] | Record<string, string>;

export type Section = "model" | "memory" | "voice" | "permissions";

export interface Def {
  name: string;
  kind: Kind;
  /** What Settings calls it. */
  label: string;
  description: string;
  default: Value;
  /** Syncs unless set to "this device only". Secrets never sync, whatever this says. */
  sync: boolean;
  /** For choice: value → what it's called. */
  choices?: Record<string, string>;
  /** For rules: the values allowed in the map. */
  rules?: readonly string[];
  min?: number;
  max?: number;
  integer?: boolean;
  /** The section of Settings it's drawn in (settings-ui.ts), under Advanced or not. None: ui/settings.ts has its own control for it, or it has none. */
  section?: Section;
  advanced?: boolean;
  /** The line under its label there, when `description` (written for beep config) doesn't suit, and what "Learn more" opens. */
  help?: string;
  more?: string;
  /** For a number picked from a list: the usual picks, the unit after each, and what 0 is called. */
  pick?: { of: number[]; unit?: string; zero?: string };
  placeholder?: string;
  /** Where an older version kept it, and how to read it from there. */
  legacy?: { key: string; read?: (raw: string) => unknown };
}

const fromPerms = (field: keyof P.Permissions) => ({ key: "beep:permissions", read: (raw: string) => (JSON.parse(raw) as Partial<P.Permissions>)[field] });
const RULE_VALUES = ["allow", "ask", "deny"] as const;

/** presets.ts's providers (it can't be imported here: it imports chat.ts, which imports this). settings.test.ts checks they match. */
export const PROVIDERS: Record<string, string> = { anthropic: "Claude (Anthropic)", local: "On this device (LFM3)" };

/** The setting that holds a provider's key or model. Claude's keep the names they had before providers. */
export const providerSetting = (id: string, what: "key" | "model") => (id === "anthropic" ? (what === "key" ? "anthropic-key" : "model") : `${what}:${id}`);

export const SETTINGS: Def[] = [
  { name: "provider", kind: "choice", label: "Provider", description: "Who runs the model. Claude uses your key; LFM3 runs on this device.", default: "anthropic", choices: PROVIDERS, sync: true, legacy: { key: "beep:provider" } },
  { name: "anthropic-key", kind: "secret", label: "Anthropic API key", description: "Your Anthropic API key. Stays in this browser and goes only to api.anthropic.com.", default: "", sync: false, legacy: { key: "beep:key" } },
  { name: "model", kind: "choice", label: "Model", description: "The Claude model that answers.", default: MODELS[0]!, choices: Object.fromEntries(MODELS.map((m) => [m, m])), sync: true, legacy: { key: "beep:model" } },
  { name: "raw-turns", kind: "number", label: "Recent turns sent word for word", description: "How many of the chat's latest turns go word for word; the packet searches everything else, so 0 tests the packet alone.", default: PROFILES.claude.rawTurns, min: 0, max: PROFILES.claude.rawTurns, integer: true, sync: true, legacy: { key: "beep:raw-turns" }, section: "model", advanced: true, help: "The packet searches everything else, so 0 tests the packet alone.", pick: { of: Array.from({ length: PROFILES.claude.rawTurns + 1 }, (_, n) => n) } },
  ...["local"].map((id): Def => ({ name: providerSetting(id, "model"), kind: "text", label: `${PROVIDERS[id]} model`, description: `The ${PROVIDERS[id]} model that answers. Empty: the provider's first suggestion.`, default: "", sync: true, legacy: { key: `beep:model:${id}` } })),
  { name: "memory", kind: "boolean", label: "Memory", description: "Off: nothing new is saved, and saved notes and the chat timeline stay out of replies. Standing rules still apply.", default: true, sync: true, section: "memory", help: "Saves what you ask it to, plus your preferences and rules.", more: "Beep also reads each chat once it goes quiet (half an hour without a message, or when a new one starts) and saves your preferences, choices and standing rules, with a one-line timeline. Find, edit or remove them in the sidebar, under What Beep remembers and Timeline. Off: nothing new is saved and saved notes stay out of replies. Standing rules still apply." },
  { name: "remember-personal", kind: "boolean", label: "Remember personal topics", description: "Let the look-back save health, religion, politics and similar details. Off: it saves them only when you ask.", default: false, sync: true, section: "memory", help: "Health, religion, politics and the like. Off: only when you ask it to." },
  { name: "review", kind: "boolean", label: "Check replies before showing them", description: "A cheaper model checks each reply against your standing rules before it's shown. Costs extra calls.", default: false, sync: true, legacy: { key: "beep:review", read: (raw) => raw === "on" }, section: "model", advanced: true, help: "Haiku checks each reply against your message and rules.", more: "If a reply broke a rule or missed something you asked, the model gets one try to fix it. Costs an extra call or two a turn, inside the spending cap." },
  { name: "topic-quiet", kind: "number", label: "Topics go quiet after", description: "Days since a topic last came up before the sidebar fades it.", default: TOPIC_SETTINGS.quietDays, min: 1, integer: true, sync: true, legacy: { key: "beep:topic-quiet" }, section: "memory", advanced: true, help: "Since a topic last came up. Quiet ones fade in the sidebar.", pick: { of: [3, 7, 14], unit: "days" } },
  { name: "topic-archive", kind: "number", label: "Topics are archived after", description: "Days since a topic last came up before it's archived.", default: TOPIC_SETTINGS.archiveDays, min: 1, integer: true, sync: true, legacy: { key: "beep:topic-archive" }, section: "memory", advanced: true, help: "Archived topics leave the sidebar until they come up again. Nothing is deleted.", pick: { of: [14, 30, 60, 90], unit: "days" } },
  { name: "welcome-hours", kind: "number", label: "Welcome back after", description: "Hours since your last message before the next one gets a catch-up note; 0 is never.", default: WELCOME.gapHours, min: 0, sync: true, legacy: { key: "beep:welcome-hours" }, section: "memory", help: "After a break this long, the reply opens with a short catch-up.", pick: { of: [4, 8, 12, 24, 0], unit: "hours", zero: "Never" } },
  { name: "preset", kind: "choice", label: "What it does without asking", description: "ask: ask before every tool call. risky: ask only before deleting or overwriting files. auto: never ask.", default: P.DEFAULT_PERMISSIONS.preset, choices: P.PRESETS, sync: true, legacy: fromPerms("preset"), section: "permissions", help: "Risky means deleting or overwriting files, or installing packages." },
  { name: "spend-cap", kind: "number", label: "Spending cap, dollars an hour", description: "Dollars of API use per rolling hour. Turns stop at the cap, whatever the preset.", default: P.DEFAULT_PERMISSIONS.capPerHour, min: 0, sync: true, legacy: fromPerms("capPerHour"), section: "permissions", help: "Replies stop at the cap, whatever else is allowed." },
  { name: "tool-rules", kind: "rules", label: "Per-tool rules", description: `allow, ask or deny for one tool, over the preset. Tools: ${Object.keys(P.TOOL_NAMES).join(", ")}.`, default: {}, rules: RULE_VALUES, sync: true, legacy: fromPerms("tools") },
  { name: "site-rules", kind: "rules", label: "Per-site rules", description: "allow, ask or deny for reading pages on a site (example.com covers its subdomains too).", default: {}, rules: RULE_VALUES, sync: true, legacy: fromPerms("sites") },
  { name: "github-grants", kind: "list", label: "Always-allowed GitHub writes", description: 'GitHub writes you said "Always allow" to, one repo each, like "push owner/name branch".', default: [], sync: true, legacy: fromPerms("grants") },
  { name: "muted-rules", kind: "list", label: "Undone standing rules", description: "Standing rules you undid, word for word; the packet leaves them out.", default: [], sync: true, legacy: { key: "beep:muted-rules" } },
  { name: "vocab", kind: "text", label: "Words it mishears", description: 'One "heard → meant" per line, fixed in what a call sends. Adds to a built-in list.', default: "", sync: true, legacy: { key: "beep:vocab" }, section: "voice", advanced: true, help: "One per line, fixed in what a call sends.", placeholder: "get hub → GitHub" },
  { name: "voice", kind: "choice", label: "Call voice", description: "The voice calls and read-aloud use. Voices run in this browser and download once, about 90 MB.", default: "af_heart", choices: VOICES, sync: false, legacy: { key: "beep:voice" }, section: "voice", help: "Runs in this browser. Downloads once, about 90 MB." },
  { name: "speed", kind: "choice", label: "Speaking speed", description: "How fast replies are read aloud.", default: "1", choices: { "0.85": "Slower", "1": "Normal", "1.2": "Faster", "1.4": "Fastest" }, sync: false, legacy: { key: "beep:speed" }, section: "voice" },
  { name: "finish", kind: "choice", label: "Voice sound", description: "Warm runs the voice through a little EQ and compression, like the big voice apps; Raw plays it as it comes.", default: "warm", choices: { warm: "Warm", raw: "Raw" }, sync: false, section: "voice", advanced: true, help: "Warm sounds closer and less dry. Raw plays it as it comes." },
  { name: "pause", kind: "choice", label: "Pause before sending", description: "How long you can stop talking on a call before your turn goes.", default: "1", choices: { "0.6": "Shorter", "1": "Normal", "1.6": "Longer" }, sync: false, legacy: { key: "beep:pause" }, section: "voice", advanced: true, help: "How long you can stop talking on a call before your turn goes." },
  { name: "sounds", kind: "choice", label: "Sounds", description: "Call chirps and the beep: 1 soft, 2.5 louder, 0 off.", default: "1", choices: { "1": "Soft", "2.5": "Louder", "0": "Off" }, sync: false, legacy: { key: "beep:sounds" }, section: "voice", help: "Chirps on a call, and a beep after a quiet spell." },
  { name: "sidebar", kind: "boolean", label: "Sidebar open", description: "Whether the sidebar starts open on a wide screen.", default: false, sync: false, legacy: { key: "beep:sidebar", read: (raw) => raw === "1" } },
];

/** The settings that make up the permissions, and the field each one fills. */
export const PERMISSION_SETTINGS: Record<string, keyof P.Permissions> = { preset: "preset", "spend-cap": "capPerHour", "tool-rules": "tools", "site-rules": "sites", "github-grants": "grants" };

export const STORE_KEY = "beep:settings";
export const FILE = "settings.json";

export interface Store {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/** settings.json in the chats repo: one entry per synced setting. An entry without a value means it was reset. */
export interface Doc {
  app: "beep";
  v: 1;
  settings: Record<string, { value?: Value; changed: string }>;
}

interface Saved {
  values: Record<string, Value>;
  /** When each setting last changed, in ms. Values moved from an older version count as changed at 0. */
  changed: Record<string, number>;
  /** true: this device only; false: syncs. Missing: the setting's default. */
  device: Record<string, boolean>;
  /** settings.json as last pulled or sent, so entries this version doesn't know (or keeps to this device) carry through. */
  remote?: Doc;
  /** The text last sent, so an unchanged file isn't sent again. */
  sent?: string;
}

export type Origin = "here" | "sync";

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** A value checked against its setting's type, in its stored shape. Throws a short, readable error. */
export function check(def: Def, v: unknown): Value {
  const bad = (why: string) => new Error(`${def.name}: ${why}`);
  switch (def.kind) {
    case "choice": {
      const s = typeof v === "number" ? String(v) : v;
      if (typeof s !== "string" || !Object.hasOwn(def.choices!, s)) throw bad(`must be one of ${Object.keys(def.choices!).join(", ")}`);
      return s;
    }
    case "number": {
      const n = typeof v === "string" && v.trim() ? Number(v) : v;
      if (typeof n !== "number" || !Number.isFinite(n)) throw bad("must be a number");
      if (def.integer && !Number.isInteger(n)) throw bad("must be a whole number");
      if (def.min !== undefined && n < def.min) throw bad(`must be at least ${def.min}`);
      if (def.max !== undefined && n > def.max) throw bad(`must be at most ${def.max}`);
      return n;
    }
    case "boolean":
      if (typeof v === "boolean") return v;
      if (typeof v === "string" && /^(on|true|yes|1)$/i.test(v)) return true;
      if (typeof v === "string" && /^(off|false|no|0|)$/i.test(v)) return false;
      throw bad("must be on or off");
    case "text":
    case "secret":
      if (typeof v !== "string") throw bad("must be text");
      return def.kind === "secret" ? v.trim() : v;
    case "list":
      if (!Array.isArray(v) || !v.every((x) => typeof x === "string")) throw bad('must be a list of text, like ["a", "b"]');
      return [...new Set(v as string[])];
    case "rules": {
      if (!v || typeof v !== "object" || Array.isArray(v)) throw bad(`must be a map like {"name": "${def.rules![0]}"}`);
      const out: Record<string, string> = {};
      for (const k of Object.keys(v).sort()) {
        const r = (v as Record<string, unknown>)[k];
        if (typeof r !== "string" || !def.rules!.includes(r)) throw bad(`${k} must be one of ${def.rules!.join(", ")}`);
        out[k] = r;
      }
      return out;
    }
  }
}

/** A value typed on the command line, in its stored shape: JSON for lists and maps, \n for new lines in text. */
export function parse(def: Def, raw: string): Value {
  if (def.kind === "list" || def.kind === "rules") {
    let v: unknown;
    try {
      v = JSON.parse(raw);
    } catch {
      throw new Error(`${def.name}: give it as JSON, like ${def.kind === "list" ? '["a", "b"]' : '{"name": "allow"}'}`);
    }
    return check(def, v);
  }
  if (def.kind === "text") return check(def, raw.replace(/\\n/g, "\n"));
  return check(def, raw);
}

/** A value as one line of text. Secrets only say whether they're set. */
export function show(def: Def, v: Value): string {
  if (def.kind === "secret") return v ? "(set, hidden)" : "(not set)";
  if (typeof v === "string") return def.kind === "text" ? JSON.stringify(v) : v;
  return typeof v === "object" ? JSON.stringify(v) : String(v);
}

export class Settings {
  readonly defs = new Map(SETTINGS.map((d) => [d.name, d]));
  private saved: Saved;
  private listeners = new Set<(name: string, origin: Origin) => void>();

  private store: Store;
  private now: () => number;
  private secrets?: Vault;
  /** Secrets still have their only sure copy in the record: it keeps them until they're sealed. */
  private moving = false;

  /** `secrets` keeps the secret settings apart from the rest (vault.ts); without it they're saved in the same record. */
  constructor(store: Store, now = () => Date.now(), secrets?: Vault) {
    this.store = store;
    this.secrets = secrets;
    this.now = now;
    let saved: Partial<Saved> = {};
    try {
      saved = JSON.parse(store.getItem(STORE_KEY) ?? "{}") ?? {};
    } catch {
      // Unreadable: start over from the defaults (and anything an older version left).
    }
    this.saved = { values: saved.values ?? {}, changed: saved.changed ?? {}, device: saved.device ?? {}, remote: saved.remote, sent: saved.sent };
    this.migrate();
    if (!secrets) return;
    // One in the record is from an older version, or from a load without the vault: newer than any sealed before it.
    for (const { name } of SETTINGS.filter((d) => d.kind === "secret")) {
      const kept = secrets.getItem(secretKey(name));
      if (Object.hasOwn(this.saved.values, name)) (this.moving = true), secrets.setItem(secretKey(name), String(this.saved.values[name]));
      else if (kept !== null) this.saved.values[name] = kept;
    }
    if (this.moving) void secrets.sealed().then((ok) => ok && ((this.moving = false), this.save()));
  }

  /** Moves values an older version kept under their own keys into the record, once. A value that doesn't fit its type stays where it was. */
  private migrate() {
    const done = new Set<string>();
    const kept = new Set<string>();
    for (const def of SETTINGS) {
      const key = def.legacy?.key;
      const raw = key ? this.store.getItem(key) : null;
      if (!key || raw === null) continue;
      if (Object.hasOwn(this.saved.values, def.name)) {
        done.add(key);
        continue;
      }
      try {
        const v = def.legacy!.read ? def.legacy!.read(raw) : def.kind === "number" ? Number(raw) : def.kind === "list" || def.kind === "rules" ? JSON.parse(raw) : raw;
        if (v !== undefined) {
          this.saved.values[def.name] = check(def, v);
          this.saved.changed[def.name] = 0;
        }
        done.add(key);
      } catch {
        kept.add(key);
      }
    }
    if (!done.size) return;
    this.save();
    for (const key of done) if (!kept.has(key)) this.store.removeItem(key);
  }

  private save() {
    const values = this.secrets && !this.moving ? Object.fromEntries(Object.entries(this.saved.values).filter(([k]) => this.defs.get(k)?.kind !== "secret")) : this.saved.values;
    this.store.setItem(STORE_KEY, JSON.stringify({ ...this.saved, values }));
  }

  private emit(name: string, origin: Origin) {
    for (const fn of this.listeners) fn(name, origin);
  }

  /** Called with a setting's name when its value changes here or from another device, or it's moved to or from this device only. Returns an unsubscribe. */
  onChange(fn: (name: string, origin: Origin) => void) {
    this.listeners.add(fn);
    return () => void this.listeners.delete(fn);
  }

  def(name: string): Def {
    const d = this.defs.get(name);
    if (!d) throw new Error(`No setting named ${name}. beep config ls lists them.`);
    return d;
  }

  get<T extends Value = Value>(name: string): T {
    const def = this.def(name);
    return (Object.hasOwn(this.saved.values, name) ? this.saved.values[name] : def.default) as T;
  }

  /** Whether it's been set here (or pulled), rather than left at its default. */
  isSet(name: string) {
    return Object.hasOwn(this.saved.values, this.def(name).name);
  }

  /** Checks and saves a value. Returns false when it was already that. */
  set(name: string, value: unknown): boolean {
    const def = this.def(name);
    const v = check(def, value);
    if (this.isSet(name) && same(v, this.saved.values[name])) return false;
    this.saved.values[name] = v;
    if (def.kind === "secret" && this.secrets) {
      this.secrets.setItem(secretKey(name), String(v));
      // Couldn't be sealed (storage is full): the record keeps it, as it would without a vault.
      void this.secrets.sealed().then((ok) => ok || ((this.moving = true), this.save())).catch(() => {});
    }
    this.saved.changed[name] = this.now();
    this.save();
    this.emit(name, "here");
    return true;
  }

  /** Back to the default. Syncs as a reset, so other devices go back to theirs too. */
  reset(name: string): boolean {
    this.def(name);
    if (!this.isSet(name)) return false;
    delete this.saved.values[name];
    if (this.def(name).kind === "secret") this.secrets?.removeItem(secretKey(name));
    this.saved.changed[name] = this.now();
    this.save();
    this.emit(name, "here");
    return true;
  }

  /** Whether this setting goes to the chats repo from this device. */
  syncs(name: string): boolean {
    const def = this.def(name);
    if (def.kind === "secret") return false;
    return this.saved.device[name] === undefined ? def.sync : !this.saved.device[name];
  }

  /** Keeps a setting to this device (on), or lets it sync (off). Secrets are always this device only. */
  setDevice(name: string, on: boolean) {
    const def = this.def(name);
    if (def.kind === "secret") {
      if (!on) throw new Error(`${name} is a secret: it never leaves this device.`);
      return;
    }
    if (on === !def.sync) delete this.saved.device[name];
    else this.saved.device[name] = on;
    this.save();
    this.emit(name, "here");
  }

  /** Whether "this device only" was picked here, against the setting's own default. */
  overridden(name: string) {
    return this.saved.device[name] !== undefined;
  }

  /** settings.json as it should be in the repo: the last pulled file, with this device's newer synced settings over it. */
  doc(): Doc {
    const settings = { ...(this.saved.remote?.settings ?? {}) };
    for (const def of SETTINGS) {
      const at = this.saved.changed[def.name];
      if (!this.syncs(def.name) || at === undefined) continue;
      const theirs = settings[def.name];
      if (theirs && Date.parse(theirs.changed) >= at) continue;
      settings[def.name] = { ...(this.isSet(def.name) ? { value: this.saved.values[def.name] } : {}), changed: new Date(at).toISOString() };
    }
    return { app: "beep", v: 1, settings };
  }

  /** The file to send, or null when the repo already has it. */
  outgoing(): string | null {
    const doc = this.doc();
    if (!Object.keys(doc.settings).length) return null;
    const text = JSON.stringify(doc, null, 2) + "\n";
    return text === this.saved.sent ? null : text;
  }

  /** After a sync sent `text`. */
  sent(text: string) {
    this.saved.sent = text;
    this.saved.remote = JSON.parse(text);
    this.save();
  }

  /** A different chats repo: send everything again, and forget what the old one had. */
  newRepo() {
    delete this.saved.sent;
    delete this.saved.remote;
    this.save();
  }

  /**
   * Takes in settings.json from the repo (its text, or already parsed). A synced setting changed there more recently than here takes that value
   * (or its default, for a reset); ties keep this device's. Returns the names that changed.
   */
  merge(input: unknown): string[] {
    let doc: Doc;
    try {
      doc = (typeof input === "string" ? JSON.parse(input) : input) as Doc;
    } catch {
      return [];
    }
    if (!doc || typeof doc.settings !== "object" || !doc.settings) return [];
    this.saved.remote = doc;
    const changed: string[] = [];
    for (const [name, entry] of Object.entries(doc.settings)) {
      const def = this.defs.get(name);
      const at = Date.parse(entry?.changed);
      if (!def || !this.syncs(name) || !Number.isFinite(at) || at <= (this.saved.changed[name] ?? -Infinity)) continue;
      let v: Value | undefined;
      try {
        v = "value" in entry ? check(def, entry.value) : undefined;
      } catch {
        continue; // A value this version can't take (an old model, say) leaves the setting as it is.
      }
      const before = this.get(name);
      if (v === undefined) delete this.saved.values[name];
      else this.saved.values[name] = v;
      this.saved.changed[name] = at;
      if (!same(before, this.get(name))) changed.push(name);
    }
    this.save();
    for (const name of changed) this.emit(name, "sync");
    return changed;
  }
}

/** The permissions the settings add up to, with one setting swapped for `override` when given. */
export function permissionsOf(s: Settings, override?: { name: string; value: Value | undefined }): P.Permissions {
  const get = (name: string) => (override?.name === name ? (override.value === undefined ? s.def(name).default : override.value) : s.get(name));
  return {
    preset: get("preset") as P.Preset,
    capPerHour: get("spend-cap") as number,
    tools: { ...(get("tool-rules") as Record<string, P.Rule>) },
    sites: { ...(get("site-rules") as Record<string, P.Rule>) },
    grants: [...(get("github-grants") as string[])],
  };
}

// ── beep config ──────────────────────────────────────────────────────────

type Result = { stdout: string; stderr: string; exitCode: number };
const out = (s: string): Result => ({ stdout: s.endsWith("\n") ? s : s + "\n", stderr: "", exitCode: 0 });
const err = (s: string, code = 1): Result => ({ stdout: "", stderr: s.endsWith("\n") ? s : s + "\n", exitCode: code });

/** Asks the user about a settings change. Absent (the evals, say): changes that need asking are refused. */
export type ApproveSetting = (ask: { label: string; detail: string }) => Promise<boolean>;

const where = (s: Settings, name: string) => (s.def(name).kind === "secret" ? "this device (secret)" : s.syncs(name) ? "synced" : "this device") + (s.overridden(name) ? " (your choice)" : "");

export const CONFIG_HELP = `beep config: this app's settings, the same ones Settings shows. Changes take effect at once and sync like changes made there.
  beep config ls                      every setting, its value and where it lives (synced or this device)
  beep config get <name>              one setting's value
  beep config set <name> <value>      change it (checked against its type)
  beep config reset <name>            back to the default
  beep config device <name> on|off    on: keep it to this device; off: sync it to the user's other devices
Lists and maps take JSON: beep config set muted-rules '["a rule"]'. One entry of a map: beep config set tool-rules.bash ask
(reset tool-rules.bash removes it). Text takes \\n for a new line. Keys are never shown and can't be set here.
A change that loosens permissions (a looser preset, a tool or site allowed, a GitHub write always allowed), or raises
the spending cap asks the user first. Change a setting only when the user asks.

Settings:
${SETTINGS.map((d) => `  ${d.name.padEnd(14)} ${d.kind === "choice" ? Object.keys(d.choices!).join("|") : d.kind}, default ${show(d, d.default)}${d.sync ? "" : ", this device by default"}\n      ${d.description}`).join("\n")}`;

/** `beep config …`: argv after "config". */
export async function runConfig(argv: string[], s: Settings, approve?: ApproveSetting): Promise<Result> {
  const [cmd, rawName, ...rest] = argv;
  if (!cmd || cmd === "help" || cmd === "--help" || cmd === "-h") return out(CONFIG_HELP);
  if (cmd === "ls" || cmd === "list") {
    const rows = SETTINGS.map((d) => {
      const v = show(d, s.get(d.name));
      return [d.name, (v.length > 60 ? v.slice(0, 59) + "…" : v) + (s.isSet(d.name) ? "" : " (default)"), where(s, d.name)];
    });
    const w = [Math.max(...rows.map((r) => r[0]!.length)), Math.max(...rows.map((r) => r[1]!.length))];
    return out([["NAME", "VALUE", "WHERE"], ...rows].map((r) => `${r[0]!.padEnd(w[0]!)}  ${r[1]!.padEnd(w[1]!)}  ${r[2]}`.trimEnd()).join("\n"));
  }
  if (!["get", "set", "reset", "device"].includes(cmd)) return err(`beep config: no command ${cmd}. Try beep config help.`, 2);
  if (!rawName) return err(`usage: beep config ${cmd} <name>${cmd === "set" ? " <value>" : cmd === "device" ? " on|off" : ""}`, 2);
  // "tool-rules.bash" is one entry of the tool-rules map.
  const dot = rawName.indexOf(".");
  const name = dot > 0 ? rawName.slice(0, dot) : rawName;
  const entry = dot > 0 ? rawName.slice(dot + 1) : undefined;
  let def: Def;
  try {
    def = s.def(name);
  } catch (e) {
    return err((e as Error).message);
  }
  if (entry !== undefined && (def.kind !== "rules" || cmd === "device")) return err(`beep config: ${name} has no entries; use ${cmd} ${name}.`, 2);

  if (cmd === "get") {
    const v = s.get(name);
    if (entry !== undefined) return out((v as Record<string, string>)[entry] ?? "(none)");
    return out(def.kind === "text" ? String(v) : show(def, v));
  }
  if (cmd === "device") {
    const on = rest[0];
    if (on !== "on" && on !== "off") return err("usage: beep config device <name> on|off", 2);
    try {
      s.setDevice(name, on === "on");
    } catch (e) {
      return err((e as Error).message);
    }
    return out(`${name}: ${where(s, name)}`);
  }

  // set and reset: work out the new value, ask first if it loosens permissions, then save.
  let next: Value | undefined;
  try {
    if (def.kind === "secret" && cmd === "set") return err(`${name} is a secret: paste it in Settings. Typed here, it would be saved in the chat.`);
    if (entry !== undefined) {
      const map = { ...(s.get(name) as Record<string, string>) };
      if (cmd === "reset") delete map[entry];
      else map[entry] = rest.join(" ");
      next = check(def, map);
    } else if (cmd === "set") {
      if (!rest.length) return err(`usage: beep config set ${name} <value>`, 2);
      next = parse(def, rest.join(" "));
    }
  } catch (e) {
    return err((e as Error).message);
  }
  if (PERMISSION_SETTINGS[name]) {
    const why = P.loosens(permissionsOf(s), permissionsOf(s, { name, value: next }));
    if (why) {
      const label = `Change ${name} to ${show(def, next ?? def.default)}?`;
      if (!approve) return err(`Not changed: this ${why}, which needs the user's OK, and there's no one to ask here.`);
      if (!(await approve({ label, detail: `This ${why}.` }))) return err(`Not changed: the user said no (this ${why}).`);
    }
  }
  if (next === undefined) s.reset(name);
  else s.set(name, next);
  return out(`${rawName}: ${entry !== undefined ? ((s.get(name) as Record<string, string>)[entry] ?? "(none)") : show(def, s.get(name))}${s.isSet(name) ? "" : " (default)"}, ${where(s, name)}`);
}
