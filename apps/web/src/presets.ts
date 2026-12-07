// The providers the settings offer: Claude, which the evals test, and LFM3 on this device. The key stays in this browser.

import { anthropicProvider, profileFor, PROFILES, type Profile, type Provider } from "@beep/core";
import { MODELS } from "./chat.ts";
import { LOCAL_MODELS, localProviderOf, onIOS } from "./local.ts";

export interface Preset {
  id: string;
  name: string;
  /** In error messages and the key's label, like "Anthropic". */
  short: string;
  /** The Messages API, or a model on this device (local.ts) with no key. */
  kind: "anthropic" | "local";
  /** Suggested models, first is the default. Empty: type one in. */
  models: string[];
  /** Where to get a key. */
  keyUrl: string;
  keyLabel: string;
  keyPlaceholder: string;
  /** One line under the picker: what's different here. */
  note: string;
  /** Setup steps, linked after the note. */
  setupUrl?: string;
}

export const PRESETS: Preset[] = [
  { id: "anthropic", name: "Claude (Anthropic)", short: "Anthropic", keyLabel: "Anthropic API key", kind: "anthropic", models: MODELS, keyUrl: "https://console.anthropic.com/settings/keys", keyPlaceholder: "sk-ant-...", note: "Paid, on your own key. Set a spending cap below." },
  { id: "local", name: "On this device (LFM3)", short: "LFM3", keyLabel: "", kind: "local", models: LOCAL_MODELS.map((m) => m.id), keyUrl: "", keyPlaceholder: "", note: `Free and private: LFM3 runs on this device's GPU (WebGPU) with no key, so your messages go to no model server. It's a small model, and slow on phones.` },
];

export const presetById = (id: string | null): Preset => PRESETS.find((p) => p.id === id) ?? PRESETS[0]!;

/** The provider for a preset and what's filled in. */
export const providerOf = (p: Preset, key: string, model = "", profile?: string): Provider =>
  p.kind === "anthropic" ? anthropicProvider(key) : localProviderOf(model, profile);

/**
 * The profile for a model, with no setting: the on-device model gets the small window only on iPhone and iPad, whose
 * tabs can't hold more; on a computer it takes the long one. Any other model goes by its size (core's profileFor).
 */
export const profileOf = (model: string): Profile =>
  LOCAL_MODELS.some((m) => m.id === model) ? (onIOS() ? PROFILES.smallLocal : PROFILES.claude) : profileFor(model);
