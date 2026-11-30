// Tilde (github.com/KealJones/tilde), the WebGPU engine that runs Kokoro for the voice and LFM3 for the on-device
// model. Plain ES modules with no build step, imported from jsDelivr at a pinned release, and only when first used,
// so it never joins the main bundle and both features share one copy.
export const TILDE = "https://cdn.jsdelivr.net/gh/KealJones/tilde@v0.2.0/src/index.js";

export const loadTilde = <T>(): Promise<T> => import(/* @vite-ignore */ TILDE) as Promise<T>;
