import { test } from "node:test";
import assert from "node:assert/strict";
import { symlinkSync } from "node:fs";
import { previewPage, previewTarget } from "../src/preview.ts";
import { previewHtml } from "../src/tools.ts";
import { tempDisk } from "./disk.ts";

test("a preview resolves the files' own links like a site rooted at the folder, and leaves other sites alone", () => {
  const root = "/repos/kiln-and-co";
  const page = `${root}/index.html`;
  assert.equal(previewTarget(page, "cart.html", root), `${root}/cart.html`);
  assert.equal(previewTarget(page, "/logo.svg?v=2", root), `${root}/logo.svg`);
  assert.equal(previewTarget(`${root}/blog/post.html`, "../styles.css", root), `${root}/styles.css`);
  assert.equal(previewTarget(page, "blog/", root), `${root}/blog/index.html`);
  for (const away of ["https://buy.stripe.com/x", "//cdn.example.com/a.js", "#top", "mailto:hello@kilnandco.studio", "data:image/png;base64,AA", "", null]) assert.equal(previewTarget(page, away, root), undefined, String(away));
});

test("a previewed page can't name a file outside its folder, or a dotfile", () => {
  const root = "/repos/site";
  const page = `${root}/blog/post.html`;
  assert.equal(previewTarget(page, "../a/../styles.css", root), `${root}/styles.css`);
  assert.equal(previewTarget(page, "..", root), `${root}/index.html`);
  assert.equal(previewTarget(page, "/home/notes.txt", root), `${root}/home/notes.txt`); // a site's / is its own root
  for (const ref of ["../../../home/notes.txt", "/../../home/notes.txt", "../../site-two/a.js", "../..", "%2e%2e/%2E%2e/%2e./home/notes.txt", "..%2f..%2fnotes.txt", "..%5c..%5cnotes.txt", "../.env", "/.git/config", ".well/a.js"])
    assert.equal(previewTarget(page, ref, root), undefined, ref);
  // A folder that is itself under a dotfolder still previews.
  assert.equal(previewTarget("/repos/x/.site/index.html", "a.js", "/repos/x/.site"), "/repos/x/.site/a.js");
});

test("the page is built without files it may not read: outside scripts stay out, and so do dotfiles", async () => {
  const el = (attrs: Record<string, string> = {}) => ({
    textContent: "",
    getAttribute: (k: string) => attrs[k] ?? null,
    removeAttribute: (k: string) => void delete attrs[k],
  });
  // Just enough of a DOM for previewPage: two scripts, and the head its own script goes in.
  const scripts = [el({ src: "../../home/.env" }), el({ src: "app.js" })];
  let nav = el();
  const doc = { querySelectorAll: (q: string) => (q === "script[src]" ? scripts : []), createElement: () => (nav = el()), head: { prepend() {} }, documentElement: { outerHTML: "" } };
  const g = globalThis as { DOMParser?: unknown };
  g.DOMParser = class { parseFromString = () => doc; };
  const read: string[] = [];
  const get = (p: string) => (read.push(p), `text of ${p}`);
  try {
    await previewPage("/repos/site/index.html", "/repos/site", {
      text: async (p) => get(p),
      bytes: async (p) => new TextEncoder().encode(get(p)),
      list: async (d) => [`${d}/data.json`, `${d}/.vscode/settings.json`, `${d}/.secret.json`],
    });
  } finally {
    delete g.DOMParser;
  }
  assert.deepEqual(scripts.map((s) => s.textContent), ["", "text of /repos/site/app.js"]);
  assert.deepEqual([...new Set(read)], ["/repos/site/index.html", "/repos/site/app.js", "/repos/site/data.json"]);
  assert.match(nav.textContent, /data\.json/);
});

test("a link in the folder doesn't lead the preview out of it", async () => {
  const disk = tempDisk();
  const fsp = disk.fs.promises;
  for (const d of ["/home", "/repos", "/repos/site"]) await fsp.mkdir(d);
  await fsp.writeFile("/home/notes.js", "private notes");
  await fsp.writeFile("/repos/site/index.html", "");
  await fsp.writeFile("/repos/site/data.json", "{}");
  for (const link of ["link.js", "link.json"]) symlinkSync(`${disk.root}/home/notes.js`, `${disk.root}/repos/site/${link}`);
  const attrs: Record<string, string> = { src: "link.js" };
  const script = { textContent: "", getAttribute: (k: string) => attrs[k], removeAttribute: (k: string) => void delete attrs[k] };
  const nav = { textContent: "" };
  const g = globalThis as { DOMParser?: unknown };
  g.DOMParser = class { parseFromString = () => ({ querySelectorAll: (q: string) => (q === "script[src]" ? [script] : []), createElement: () => nav, head: { prepend() {} }, documentElement: { outerHTML: "" } }); };
  try {
    await previewHtml("/repos/site/index.html", "/repos/site", disk);
  } finally {
    delete g.DOMParser;
  }
  assert.match(script.textContent, /preview: no file/);
  assert.match(nav.textContent, /data\.json/);
  assert.doesNotMatch(nav.textContent, /link\.json/);
});

test("a page in a subfolder still reaches its project with ../, and no further", () => {
  const page = "/repos/site/blog/post.html";
  assert.equal(previewTarget(page, "../styles.css", "/repos/site/blog"), "/repos/site/styles.css");
  assert.equal(previewTarget("/home/site/blog/post.html", "../a.js", "/home/site/blog"), "/home/site/a.js");
  for (const ref of ["../../other/a.js", "../../../home/x.txt", "../.env"]) assert.equal(previewTarget(page, ref, "/repos/site/blog"), undefined, ref);
  assert.equal(previewTarget("/home/site/index.html", "../notes.txt", "/home/site"), undefined);
});
