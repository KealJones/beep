// Tilde (github.com/KealJones/tilde), the WebGPU engine that runs Kokoro for the voice and LFM3 for the on-device
// model. Plain ES modules with no build step, imported from jsDelivr only when first used, so it never joins the main
// bundle and both features share one copy. Pinned to v0.2.0's commit, not its tag: a tag can be moved, and this code
// runs in the page, next to the keys and the chats.
export const TILDE = "https://cdn.jsdelivr.net/gh/KealJones/tilde@7e9a79e08b4a133603a5d2688f5f814e20b5f548/src/index.js";

export const loadTilde = <T>(): Promise<T> => import(/* @vite-ignore */ TILDE) as Promise<T>;
