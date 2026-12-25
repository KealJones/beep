// Pictures of every main screen (page.mjs's tour) on a computer and a phone, light and dark, from the built app.
// Run: npm run build -w @beep/web && npm run shots [folder] [before]
//   folder: where they go; apps/web/shots by default.
//   before: a folder or web address with an earlier set. The ones that changed are listed, with the old picture kept
//           next to the new one, in <folder>/changed.json.
// The pull-request preview runs this against the live site's set and shows what changed in a comment (pr-preview.yml).

import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { browser, finish, LOOKS, tour } from "./page.mjs";

const out = process.argv[2] ?? fileURLToPath(new URL("../shots", import.meta.url));
const before = process.argv[3];
await rm(out, { recursive: true, force: true });
await mkdir(`${out}/before`, { recursive: true });
const old = async (file) => {
  if (!/^https?:/.test(before)) return readFile(`${before}/${file}`).catch(() => null);
  const res = await fetch(`${before}/${file}`).catch(() => null);
  return res?.ok ? Buffer.from(await res.arrayBuffer()) : null;
};
/** How many pixels look different. The same page drawn twice can differ by a few dozen, on curved edges. */
const canvas = await browser.newPage();
const NOISE = 60;
const difference = (a, b) => canvas.evaluate(async (pictures) => {
  const [x, y] = await Promise.all(pictures.map(async (p) => {
    const image = await createImageBitmap(await (await fetch(`data:image/png;base64,${p}`)).blob());
    const c = new OffscreenCanvas(image.width, image.height).getContext("2d");
    c.drawImage(image, 0, 0);
    return c.getImageData(0, 0, image.width, image.height);
  }));
  if (x.width !== y.width || x.height !== y.height) return Infinity;
  let n = 0;
  for (let i = 0; i < x.data.length; i += 4) if ([0, 1, 2].some((k) => Math.abs(x.data[i + k] - y.data[i + k]) > 8)) n++;
  return n;
}, [a, b].map((p) => p.toString("base64")));
const changed = [];
await Promise.all(LOOKS.map((look) => tour(look, async (name, page) => {
  await page.evaluate(() => {
    document.getElementById("version").textContent = ""; // the live site's differs from every preview's
    return document.fonts.ready;
  });
  const file = `${look.name}-${name}.png`;
  const now = await page.screenshot({ path: `${out}/${file}`, caret: "hide", animations: "disabled" });
  const was = before && (await old(file));
  if (!before || (was && (was.equals(now) || (await difference(was, now)) <= NOISE))) return;
  if (was) await writeFile(`${out}/before/${file}`, was);
  changed.push({ file, screen: name, look: look.name, isNew: !was });
})));
changed.sort((a, b) => a.screen.localeCompare(b.screen) || a.look.localeCompare(b.look));
await writeFile(`${out}/changed.json`, JSON.stringify(changed));
console.log(before ? `${changed.length} changed: ${changed.map((c) => c.file).join(", ") || "none"}` : `Pictures in ${out}`);
await finish(false);
