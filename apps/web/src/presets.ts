// The providers the settings offer. Each key stays in this browser and goes only to its provider's own URL.

import { anthropicProvider, openAIProvider, profileByName, profileFor, PROFILES, type Profile, type Provider } from "@beep/core";
import { MODELS } from "./chat.ts";
import { LOCAL_MODELS, localProviderOf } from "./local.ts";

export interface Preset {
  id: string;
  name: string;
  /** In error messages and the key's label, like "Groq". */
  short: string;
  /** Messages API, OpenAI-compatible chat completions at `baseUrl`, or a model on this device (local.ts), with no key. */
  kind: "anthropic" | "openai" | "local";
  /** Empty when you fill it in (your own relay or server). */
  baseUrl: string;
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

const NO_WEB = "No web search or page reading here: those are Claude-only.";

export const PRESETS: Preset[] = [
  { id: "anthropic", name: "Claude (Anthropic)", short: "Anthropic", keyLabel: "Anthropic API key", kind: "anthropic", baseUrl: "https://api.anthropic.com", models: MODELS, keyUrl: "https://console.anthropic.com/settings/keys", keyPlaceholder: "sk-ant-...", note: "Paid, on your own key. Set a spending cap below." },
  { id: "groq", name: "Groq (free tier)", short: "Groq", keyLabel: "Groq API key", kind: "openai", baseUrl: "https://api.groq.com/openai/v1", models: ["openai/gpt-oss-120b", "openai/gpt-oss-20b", "llama-3.3-70b-versatile", "llama-3.1-8b-instant"], keyUrl: "https://console.groq.com/keys", keyPlaceholder: "gsk_...", note: `Free with rate limits. ${NO_WEB}` },
  { id: "gemini", name: "Gemini (free tier)", short: "Gemini", keyLabel: "Gemini API key", kind: "openai", baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai", models: ["gemini-3.8-flash"], keyUrl: "https://aistudio.google.com/apikey", keyPlaceholder: "AIza...", note: `Free with rate limits, but Google may use what you send on the free tier to improve its models. ${NO_WEB}` },
  { id: "openrouter", name: "OpenRouter (free models)", short: "OpenRouter", keyLabel: "OpenRouter API key", kind: "openai", baseUrl: "https://openrouter.ai/api/v1", models: ["google/gemma-4-31b-it:free", "nvidia/nemotron-3-ultra-550b-a55b:free", "liquid/lfm-3-1.7b:free"], keyUrl: "https://openrouter.ai/keys", keyPlaceholder: "sk-or-...", note: `Models ending in :free cost nothing; some log what you send, so check the model's page. ${NO_WEB}` },
  { id: "cloudflare", name: "Cloudflare Workers AI", short: "Workers AI", keyLabel: "Cloudflare API token", kind: "openai", baseUrl: "", models: ["@cf/meta/llama-3.3-70b-instruct-fp8-fast", "@cf/openai/gpt-oss-120b"], keyUrl: "https://dash.cloudflare.com/profile/api-tokens", keyPlaceholder: "Token with Workers AI access", note: `Free daily allowance. Cloudflare's API doesn't take calls from web pages, so it goes through a small relay Worker you deploy to your own account. ${NO_WEB}`, setupUrl: "https://github.com/KealJones/beep/blob/main/apps/web/relay/workers-ai.ts" },
  { id: "local", name: "On this device (LFM3)", short: "LFM3", keyLabel: "", kind: "local", baseUrl: "", models: LOCAL_MODELS.map((m) => m.id), keyUrl: "", keyPlaceholder: "", note: `Free and private: LFM3 runs on this device's GPU (WebGPU) with no key, so your messages go to no model server. It's a small model, and slow on phones. ${NO_WEB}` },
  { id: "custom", name: "Other OpenAI-compatible", short: "The provider", keyLabel: "API key", kind: "openai", baseUrl: "", models: [], keyUrl: "", keyPlaceholder: "API key", note: `Any server with a /chat/completions endpoint that allows calls from web pages. ${NO_WEB}` },
];

export const presetById = (id: string | null): Preset => PRESETS.find((p) => p.id === id) ?? PRESETS[0]!;

/** Where calls go: the base URL's host, for "stays in this browser and goes only to …". */
export const hostOf = (url: string) => {
  try {
    return new URL(url).host;
  } catch {
    return "";
  }
};

/** The provider for a preset and what's filled in. */
export const providerOf = (p: Preset, key: string, baseUrl: string, model = "", profile?: string): Provider =>
  p.kind === "anthropic" ? anthropicProvider(key) : p.kind === "local" ? localProviderOf(model, profile) : openAIProvider({ name: p.short, baseUrl, key });

/** The profile picked in settings: "auto" goes by the model (core's profileFor). */
export const profileOf = (choice: string, model: string): Profile =>
  choice === "auto" ? profileFor(model) : (profileByName(choice) ?? PROFILES.claude);
