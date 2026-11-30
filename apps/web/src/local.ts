// The on-device model: LFM3 on this browser's GPU through Tilde. Nothing downloads until the Download button in
// Settings; the file then stays in the browser's Cache Storage, and the model loads onto the GPU from there.

import { localProvider, PROFILES, type LocalModel, type Provider } from "@beep/core";
import { loadTilde } from "./tilde.ts";

export interface LocalFile {
  /** The model ID in settings; its size in the name picks the small-local profile (core's profileFor). */
  id: string;
  name: string;
  url: string;
  bytes: number;
}

// LFM3 comes in one text size, 1.7B, and Tilde's LFM3 kernels take Q4_0 weights, so this is the one file it runs
// (1.05 GB; about 1.1 GB on the GPU at a 4K context, which fits an iPhone's ~1.9 GB per tab).
export const LOCAL_MODELS: LocalFile[] = [
  { id: "lfm3-1.7b", name: "LFM3 1.7B", url: "https://huggingface.co/LiquidAI/LFM3-1.7B-GGUF/resolve/main/LFM3-1.7B-QAD-Q4_0.gguf", bytes: 1_049_615_680 },
];
export const localFile = (id: string): LocalFile => LOCAL_MODELS.find((m) => m.id === id) ?? LOCAL_MODELS[0]!;

export const hasWebGPU = () => typeof navigator !== "undefined" && !!(navigator as { gpu?: unknown }).gpu;
export const NO_WEBGPU = "This browser has no WebGPU, so the model can't run here. Try a recent Chrome, Edge or Safari.";

/** "1.05 GB", "340 MB". */
export const sizeOf = (bytes: number) => (bytes >= 1e9 ? `${(bytes / 1e9).toFixed(2)} GB` : `${Math.round(bytes / 1e6)} MB`);

type TildeModel = LocalModel & { gpu: { lost: unknown } };
type TildeLib = {
  Tilde: { load(url: string, o: { ctx: number }): Promise<TildeModel> };
  cacheFile(url: string, o: { size: number; onProgress: (done: number, total: number) => void; signal?: AbortSignal }): Promise<void>;
  cachedFileInfo(key: string, cacheName: string, o: { size: number }): Promise<{ stored: number; complete: boolean }>;
};

/** How much of the file this browser has. */
export async function localStatus(m: LocalFile): Promise<{ stored: number; complete: boolean }> {
  const t = await loadTilde<TildeLib>();
  return t.cachedFileInfo(m.url, "tilde-v1", { size: m.bytes });
}

/** Downloads the file into the browser's cache, picking up where an earlier try stopped. */
export async function downloadLocal(m: LocalFile, onProgress: (done: number, total: number) => void, signal?: AbortSignal) {
  if (!hasWebGPU()) throw new Error(NO_WEBGPU);
  const t = await loadTilde<TildeLib>();
  await t.cacheFile(m.url, { size: m.bytes, onProgress, signal });
}

const loaded = new Map<string, Promise<TildeModel>>();

/** The model on the GPU, loaded from the cache once per page. Never downloads: an incomplete file is an error. */
export async function loadLocal(m: LocalFile): Promise<TildeModel> {
  const had = loaded.get(m.id);
  const llm = had && (await had.catch(() => null));
  // A GPU the browser took back (memory pressure, the ~3 s watchdog) loads again.
  if (llm && !llm.gpu.lost) return llm;
  if (had && loaded.get(m.id) !== had) return loadLocal(m);
  const ready = (async () => {
    if (!hasWebGPU()) throw new Error(NO_WEBGPU);
    const t = await loadTilde<TildeLib>();
    if (!(await t.cachedFileInfo(m.url, "tilde-v1", { size: m.bytes })).complete) throw new Error(`Download ${m.name} in Settings first.`);
    // The window the small-local profile is sized for.
    return t.Tilde.load(m.url, { ctx: PROFILES.smallLocal.contextWindow });
  })();
  loaded.set(m.id, ready);
  // A failed load is tried again next time.
  ready.catch(() => loaded.get(m.id) === ready && loaded.delete(m.id));
  return ready;
}

export const localProviderOf = (id: string): Provider => {
  const m = localFile(id);
  return localProvider(m.name, () => loadLocal(m));
};
