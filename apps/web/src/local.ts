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
// (1.05 GB; about 1.1 GB on the GPU at a 4K context, which fits an iPhone's ~1.9 GB per tab). Pinned to a revision:
// the URL is the cache key, so a re-upload under "main" would mix pieces of two files into one download.
export const LOCAL_MODELS: LocalFile[] = [
  { id: "lfm3-1.7b", name: "LFM3 1.7B", url: "https://huggingface.co/LiquidAI/LFM3-1.7B-GGUF/resolve/cd0c74c575b5c416f3011b5b4c298077f26ca8c2/LFM3-1.7B-QAD-Q4_0.gguf", bytes: 1_049_615_680 },
];
export const localFile = (id: string): LocalFile => LOCAL_MODELS.find((m) => m.id === id) ?? LOCAL_MODELS[0]!;

/** iPhone and iPad (an iPad's Safari says "Macintosh", but has touch): a tab gets about 1.9 GB, so the model runs small. */
export const onIOS = () =>
  typeof navigator !== "undefined" && (/iPhone|iPad|iPod/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1));
/** The model's context on a computer, where the long profile runs it (presets.ts profileOf). */
const DESKTOP_CTX = 32_768;

export const hasWebGPU = () => typeof navigator !== "undefined" && !!(navigator as { gpu?: unknown }).gpu;
export const NO_WEBGPU = "This browser has no WebGPU, so the model can't run here. Try a recent Chrome, Edge or Safari.";

/** "1.05 GB", "340 MB". */
export const sizeOf = (bytes: number) => (bytes >= 1e9 ? `${(bytes / 1e9).toFixed(2)} GB` : `${Math.round(bytes / 1e6)} MB`);

type TildeModel = LocalModel & { gpu: { lost: unknown } };
type ByteSource = { size: number; read(offset: number, length: number): Promise<Uint8Array> };
export type TildeLib = {
  Tilde: { load(url: string, o: { ctx: number }): Promise<TildeModel> };
  httpSource(url: string): ByteSource;
  cacheFile(url: string, o: { size: number; source: ByteSource; onProgress: (done: number, total: number) => void; signal?: AbortSignal }): Promise<void>;
  removeCachedFile(key: string): Promise<void>;
};

// Tilde's cache layout (cache.js at the pinned commit): 16 MB pieces, then a size record written last.
const PIECE = 16 << 20;
type PieceCache = Pick<Cache, "keys" | "match">;

/**
 * How much of the file this browser has. Complete only once a download finished at the expected size: cacheFile
 * records the size last, and loading never writes this file's pieces. Counted from the cache's keys, not Tilde's
 * cachedFileInfo: that matches every piece, and on iPhone Safari a match reads the piece's whole body into the page.
 * Right after a download that came to 2 GB per message and iOS killed the tab before the model loaded.
 */
export async function localStatus(m: LocalFile, cache?: PieceCache): Promise<{ stored: number; complete: boolean }> {
  cache ??= await caches.open("tilde-v1");
  const prefix = `https://tilde.cache/${encodeURIComponent(m.url)}/`;
  const have = new Set((await cache.keys()).map((r) => r.url));
  let stored = 0;
  for (let i = 0; i * PIECE < m.bytes; i++) if (have.has(`${prefix}${PIECE}/${i}`)) stored += Math.min(PIECE, m.bytes - i * PIECE);
  const size = Number(await (await cache.match(prefix + "size"))?.text()) || 0;
  return { stored, complete: size === m.bytes && stored === m.bytes };
}

/**
 * Downloads the file into the browser's cache, picking up where an earlier try stopped. The server's size is checked
 * before anything downloads and the cached file after; a file that doesn't match is deleted.
 */
export async function downloadLocal(m: LocalFile, onProgress: (done: number, total: number) => void, signal?: AbortSignal, t?: TildeLib, cache?: PieceCache) {
  t ??= await loadTilde<TildeLib>();
  const source = t.httpSource(m.url);
  await source.read(0, 1);
  if (source.size !== m.bytes) throw new Error(`The server's copy of ${m.name} is ${source.size} bytes, not the ${m.bytes} expected`);
  await t.cacheFile(m.url, { size: m.bytes, source, onProgress, signal });
  if (!(await localStatus(m, cache)).complete) {
    await t.removeCachedFile(m.url);
    throw new Error(`The downloaded file didn't come out at ${m.bytes} bytes, so it was deleted. Try again.`);
  }
}

/** downloadLocal in a worker, which the page ends when it's done, so the 1 GB the download passes through goes with it. */
export function downloadInWorker(m: LocalFile, onProgress: (done: number, total: number) => void): Promise<void> {
  if (!hasWebGPU()) return Promise.reject(new Error(NO_WEBGPU));
  const w = new Worker(new URL("./download-worker.ts", import.meta.url), { type: "module" });
  return new Promise<void>((resolve, reject) => {
    w.onmessage = ({ data }: MessageEvent<{ progress?: [number, number]; error?: string }>) =>
      data.progress ? onProgress(...data.progress) : data.error ? reject(new Error(data.error)) : resolve();
    w.onerror = (e) => reject(new Error(e.message || "the download worker didn't start"));
    w.postMessage(m.id);
  }).finally(() => w.terminate());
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
    if (!(await localStatus(m)).complete) throw new Error(`Download ${m.name} in Settings first.`);
    // The small-local profile's window on iPhone and iPad; a long one on a computer.
    return t.Tilde.load(m.url, { ctx: onIOS() ? PROFILES.smallLocal.contextWindow : DESKTOP_CTX });
  })();
  loaded.set(m.id, ready);
  // A failed load is tried again next time.
  ready.catch(() => loaded.get(m.id) === ready && loaded.delete(m.id));
  return ready;
}

export const localProviderOf = (id: string, profile?: string): Provider => {
  const m = localFile(id);
  return localProvider(m.name, () => loadLocal(m), { profile });
};
