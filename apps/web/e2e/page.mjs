// What the browser checks (smoke.mjs) and the pictures (shots.mjs) share: the built app served locally, a fresh browser
// profile with every network call faked, and the screens worth looking at.

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { preview } from "vite";

const root = fileURLToPath(new URL("..", import.meta.url));
const server = process.env.BEEP_URL ? null : await preview({ root, preview: { port: 0 }, logLevel: "error" });
const url = process.env.BEEP_URL ?? server.resolvedUrls.local[0];
const model = Object.fromEntries(await Promise.all(["tokenizer.json", "model.safetensors"].map(async (f) => [f, await readFile(`${process.env.BEEP_MODEL_DIR ?? fileURLToPath(new URL("../../../evals/data/models/potion-base-8M", import.meta.url))}/${f}`)])));
export const browser = await chromium.launch();
const cors = { "access-control-allow-origin": "*", "access-control-allow-headers": "*", "access-control-allow-methods": "*" };

/** A fresh browser profile past setup. `api.reply(body)` answers a model call: content blocks, or a promise of them. */
export async function profile({ store = {}, settings = {}, ...options } = {}) {
  const context = await browser.newContext(options);
  const api = { calls: [], reply: () => null };
  const github = { calls: [], head: "c1" };
  await context.route("**/*", async (route) => {
    const u = route.request().url();
    const method = route.request().method();
    if (u.startsWith(url)) return route.continue();
    if (method === "OPTIONS") return route.fulfill({ status: 204, headers: cors });
    const json = (body) => route.fulfill({ status: 200, headers: cors, contentType: "application/json", body: JSON.stringify(body) }).catch(() => {});
    if (u.includes("huggingface.co")) return route.fulfill({ status: 200, headers: cors, body: model[u.split("/").pop()] });
    if (u.includes("api.anthropic.com")) {
      const body = JSON.parse(route.request().postData());
      api.calls.push(body);
      const content = (await api.reply(body)) ?? [{ type: "text", text: `Reply ${api.calls.length}.` }];
      return json({ content, stop_reason: content.some((c) => c.type === "tool_use") ? "tool_use" : "end_turn", usage: { input_tokens: 10, output_tokens: 5 } });
    }
    if (u.includes("api.github.com")) {
      github.calls.push(`${method} ${new URL(u).pathname.replace("/repos/o/r", "")}`);
      if (u.includes("/git/ref/")) return json({ object: { sha: github.head } });
      if (u.includes("recursive=1")) return json({ tree: [] });
      if (method === "GET" && u.includes("/git/commits/")) return json({ tree: { sha: "t" } });
      return json({ sha: `s${github.calls.length}`, login: "o" });
    }
    return route.abort();
  });
  await context.addInitScript(([store, settings]) => {
    if (localStorage.getItem("e2e")) return;
    const all = { e2e: "1", "beep:setup-done": "1", "beep:telemetry": "off", "beep:settings": JSON.stringify({ values: { "anthropic-key": "sk-test", ...settings }, changed: {}, device: {} }), ...store };
    for (const [k, v] of Object.entries(all)) localStorage.setItem(k, v);
  }, [store, settings]);
  const open = async () => {
    const page = await context.newPage();
    page.errors = [];
    page.on("pageerror", (e) => page.errors.push(e.message));
    page.on("dialog", (d) => d.accept());
    await page.goto(url);
    await page.waitForSelector("#log > *");
    return page;
  };
  return { context, api, github, open };
}
export const send = async (page, text) => {
  await page.fill("#input", text);
  await page.click("#send");
};
export const said = (page, text) => page.locator("#log .bubble", { hasText: text }).first().waitFor();
export const stored = (page) =>
  page.evaluate(() => new Promise((ok) => {
    const r = indexedDB.open("long-con", 1);
    r.onsuccess = () => {
      const g = r.result.transaction("attachments").objectStore("attachments").get("log:all");
      g.onsuccess = () => (r.result.close(), ok((g.result ?? []).map((t) => t.content)));
    };
  }));
export const until = async (what, check) => {
  for (let i = 0; i < 100; i++) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.fail(`never happened: ${what}`);
};

/** Closes the browser and the server, and ends the script. */
export async function finish(failed) {
  await browser.close();
  await server?.close();
  process.exit(failed ? 1 : 0);
}

/** Selects one element's text, as a drag across it would. */
export const select = (page, selector, nth = 0) => page.locator(selector).nth(nth).evaluate((node) => getSelection().selectAllChildren(node));

/** The sizes and themes every screen has to work in. */
export const LOOKS = [["desktop", 1440, 900], ["phone", 390, 844]].flatMap(([device, width, height]) =>
  ["light", "dark"].map((colorScheme) => ({ name: `${device}-${colorScheme}`, options: { viewport: { width, height }, colorScheme, reducedMotion: "reduce", ...(device === "phone" ? { hasTouch: true, isMobile: true } : {}) } })));

/**
 * Every main screen in one look, in order, each handed to `visit(name, page)`. A new screen or panel goes in here, and is
 * then scanned for accessibility and pictured on every pull request.
 */
export async function tour({ options }, visit) {
  const narrow = options.viewport.width < 761;
  const { open, api, context } = await profile({ ...options, settings: { preset: "ask" }, store: { "beep:setup-done": "" } });
  await context.clock.install({ time: new Date("2026-03-02T10:00:00") }); // so pictures of the same thing are the same
  const page = await open();
  await visit("setup", page);
  await page.evaluate(() => document.getElementById("setup").close());
  await visit("empty", page);
  const replies = ["Sure! Here's the plan:\n\n1. Fix the **header**\n2. Check `cart.html`\n3. Ship it", "Done. The cart page matches the shop page now, and the logo links home."];
  api.reply = () => [{ type: "text", text: replies[(api.calls.length - 1) % 2] }];
  for (const text of ["What should we do about the site today?", "Always show me the diff first. ok, go"]) {
    const n = await page.locator("#log .row.assistant[data-key]").count();
    await send(page, text);
    await until("a reply", async () => (await page.locator("#log .row.assistant[data-key]").count()) > n);
  }
  await visit("chat", page);
  // A touch screen gets there from the message's menu, which selects all of it to narrow down.
  if (narrow) {
    await page.locator("#log .row.assistant .more-button").first().click();
    await page.click('#menu [data-act="reply"]');
  }
  await select(page, "#log .row.assistant .bubble li", 1);
  await page.locator("#log ~ form .reply-pill").waitFor();
  await visit("reply", page);
  await page.click("#log ~ form .reply-pill");
  await page.keyboard.type("Which part of it?");
  await visit("quotes", page);
  await page.click("#quotes .icon");
  await page.locator("#log .more-button").last().click({ force: true });
  await visit("menu", page);
  await page.click('#menu [data-act="branch"]');
  await visit("thread", page);
  await page.click("#thread-close");
  await page.click("#open-side");
  for (const tab of ["topics", "loops", "data"]) {
    await page.click(`#tab-${tab}`);
    await visit(`sidebar-${tab}`, page);
  }
  await page.click(narrow ? "#close-side" : "#open-side");
  await page.click("#open-settings");
  if (narrow) await visit("settings", page);
  for (const pane of await page.$$eval("#settings-nav button", (all) => all.map((b) => b.dataset.pane))) {
    await page.click(`[data-pane=${pane}]`);
    await visit(`settings-${pane}`, page);
    if (narrow) await page.click("#settings-back");
  }
  await page.keyboard.press("Escape");
  api.reply = () => [{ type: "tool_use", id: "t1", name: "bash", input: { command: "rm -r /home/old" } }];
  await send(page, "clear out the old folder");
  await page.locator("#log .approval").waitFor();
  await visit("approval", page);
  await page.locator("#log .approval button", { hasText: "Don't" }).click();
  await page.evaluate(() => 0);
  await context.close();
}
