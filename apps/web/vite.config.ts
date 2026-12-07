import { readFileSync } from "node:fs";
import { defineConfig } from "vite";

// Relative base, so the build works at any Pages path (kealjones.com/beep/ or a fork's).
// GitHub Pages runs Jekyll, which drops files starting with "_", like Vite's __vite-browser-external chunk.
const output = { chunkFileNames: (c: { name: string }) => `assets/${c.name.replace(/^_+/, "")}-[hash].js` };
export default defineConfig({
  base: "./",
  // The app's version (package.json), shown in the Data panel; CHANGELOG.md says what each one changed.
  define: { __BEEP_VERSION__: JSON.stringify(JSON.parse(readFileSync(new URL("package.json", import.meta.url), "utf8")).version) },
  build: { rollupOptions: { output } },
  worker: { format: "es", rollupOptions: { output } },
});
