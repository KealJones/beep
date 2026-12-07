import { readFileSync } from "node:fs";
import { defineConfig } from "vite";

// Relative base, so the build works at any Pages path (kealjones.com/beep/ or a fork's).
// GitHub Pages runs Jekyll, which drops files starting with "_", like Vite's __vite-browser-external chunk.
const output = { chunkFileNames: (c: { name: string }) => `assets/${c.name.replace(/^_+/, "")}-[hash].js` };
export default defineConfig({
  base: "./",
  // The version shown in the Data panel: the release this commit is (pages.yml sets BEEP_VERSION from scripts/release.ts),
  // or package.json's in a local build.
  define: { __BEEP_VERSION__: JSON.stringify(process.env.BEEP_VERSION || JSON.parse(readFileSync(new URL("package.json", import.meta.url), "utf8")).version) },
  build: { rollupOptions: { output } },
  worker: { format: "es", rollupOptions: { output } },
});
