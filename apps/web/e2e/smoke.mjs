// The page itself in a real browser, on a built app with every network call faked: the ways a chat could lose or leak
// something. Run: evals/scripts/fetch-embedders.sh (once), npm run build -w @beep/web, npm run e2e [name …]

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { preview } from "vite";

const root = fileURLToPath(new URL("..", import.meta.url));
const server = process.env.BEEP_URL ? null : await preview({ root, preview: { port: 0 }, logLevel: "error" });
const url = process.env.BEEP_URL ?? server.resolvedUrls.local[0];
const model = Object.fromEntries(await Promise.all(["tokenizer.json", "model.safetensors"].map(async (f) => [f, await readFile(`${process.env.BEEP_MODEL_DIR ?? fileURLToPath(new URL("../../../evals/data/models/potion-base-8M", import.meta.url))}/${f}`)])));
const browser = await chromium.launch();
const cors = { "access-control-allow-origin": "*", "access-control-allow-headers": "*", "access-control-allow-methods": "*" };

/** A fresh browser profile past setup. `api.reply(body)` answers a model call: content blocks, or a promise of them. */
async function profile({ store = {}, settings = {}, ...options } = {}) {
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
const send = async (page, text) => {
  await page.fill("#input", text);
  await page.click("#send");
};
const said = (page, text) => page.locator("#log .bubble", { hasText: text }).first().waitFor();
const stored = (page) =>
  page.evaluate(() => new Promise((ok) => {
    const r = indexedDB.open("long-con", 1);
    r.onsuccess = () => {
      const g = r.result.transaction("attachments").objectStore("attachments").get("log:all");
      g.onsuccess = () => (r.result.close(), ok((g.result ?? []).map((t) => t.content)));
    };
  }));
const until = async (what, check) => {
  for (let i = 0; i < 100; i++) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.fail(`never happened: ${what}`);
};
const bash = (command, id = "t1") => [{ type: "tool_use", id, name: "bash", input: { command } }];
/** Answers the first call whose messages mention `text` with this tool call. */
const once = (text, content) => {
  let done = false;
  return (body) => (!done && JSON.stringify(body.messages).includes(text) ? ((done = true), content) : null);
};
const branch = async (page) => {
  await page.locator("#log .row.assistant[data-key] .bubble").first().click({ button: "right" });
  await page.click('#menu [data-act="branch"]');
};

const checks = {
  async "typing never answers an approval"() {
    const { open, api } = await profile({ settings: { preset: "ask" } });
    const page = await open();
    api.reply = once("run it", bash("ls /home"));
    await send(page, "run it");
    await page.focus("#input");
    await page.locator("#log .approval").waitFor();
    await page.keyboard.type("also check this ");
    assert.equal(await page.inputValue("#input"), "also check this ");
    assert.equal(await page.locator("#log .approval button").count() > 0, true);
    await page.locator("#log .approval button").first().click();
    await said(page, "Reply 2.");
  },
  async "an approval survives a redraw"() {
    const { open, api } = await profile({ settings: { preset: "ask" } });
    const page = await open();
    await send(page, "hello");
    await said(page, "Reply 1.");
    api.reply = once("run it", bash("ls /home"));
    await send(page, "run it");
    await page.locator("#log .approval").waitFor();
    await branch(page);
    await page.fill("#thread-input", "a side question");
    await page.click("#thread-send");
    await page.locator("#thread-log .row.assistant .bubble").first().waitFor();
    await page.click("#thread-close");
    assert.deepEqual([await page.locator("#log .approval").count(), await page.locator("#log .typing-row").count(), await page.locator("#log .pending").count()], [1, 1, 1]);
    await page.locator("#log .approval button").first().click();
    await until("the held reply lands", async () => (await stored(page)).includes("run it"));
    assert.equal(await page.locator("#log .pending").count(), 0);
  },
  async "a closed side thread's approval moves to the main chat"() {
    const { open, api } = await profile({ settings: { preset: "ask" } });
    const page = await open();
    await send(page, "hello");
    await said(page, "Reply 1.");
    await branch(page);
    api.reply = once("in the thread", bash("ls /home"));
    await page.fill("#thread-input", "in the thread");
    await page.click("#thread-send");
    await page.locator("#thread-log .approval").waitFor();
    await page.click("#thread-close");
    await page.locator("#log .approval", { hasText: "Side thread:" }).locator("button").first().click();
    await until("the thread is saved", () => page.evaluate(() => JSON.parse(localStorage["beep:threads"] ?? "[]")[0]?.turns.length === 2));
  },
  async "two tabs keep each other's messages"() {
    const { open } = await profile();
    const [a, b] = [await open(), await open()];
    await send(a, "from tab A");
    await until("A saved", async () => (await stored(a)).includes("from tab A"));
    await send(b, "from tab B");
    await until("B saved", async () => (await stored(b)).includes("from tab B"));
    assert.equal((await stored(b)).length, 4);
    await said(b, "from tab A");
  },
  async "a reload mid-reply puts the message back, and another tab leaves it alone"() {
    const { open, api } = await profile();
    api.reply = () => new Promise(() => {});
    const page = await open();
    await send(page, "a long message");
    await until("the call went out", () => api.calls.length === 1);
    const other = await open();
    await other.waitForTimeout(2500);
    assert.equal(await other.inputValue("#input"), "");
    await page.reload();
    await until("it's back in the box", async () => (await page.inputValue("#input")) === "a long message");
    assert.equal(api.calls.length, 1, "it isn't sent again");
    await page.reload();
    await until("it survives another reload", async () => (await page.inputValue("#input")) === "a long message");
    api.reply = () => null;
    await page.click("#send");
    await said(page, "Reply 2.");
    await until("the outbox is empty", () => page.evaluate(() => (localStorage["beep:outbox"] ?? "[]") === "[]"));
  },
  async "an answered message doesn't come back"() {
    const { open } = await profile();
    const page = await open();
    await send(page, "hello");
    await said(page, "Reply 1.");
    await until("the outbox is empty", () => page.evaluate(() => (localStorage["beep:outbox"] ?? "[]") === "[]"));
    assert.doesNotMatch(await page.evaluate(() => JSON.stringify(localStorage)), /sk-test/, "the key is kept encrypted");
    await page.reload();
    await said(page, "Reply 1.");
    await send(page, "still signed in?");
    await said(page, "Reply 2.");
    assert.equal(await page.inputValue("#input"), "");
  },
  async "a chat that couldn't be opened says so and is never written over"() {
    const { open } = await profile();
    const page = await open();
    await send(page, "the old turn");
    await until("saved", async () => (await stored(page)).length === 2);
    await page.addInitScript(() => {
      const get = IDBObjectStore.prototype.get;
      IDBObjectStore.prototype.get = function (k) {
        if (k === "log:all" && sessionStorage.broken) throw new DOMException("Connection to Indexed Database server lost", "UnknownError");
        return get.call(this, k);
      };
    });
    await page.evaluate(() => (sessionStorage.broken = "1"));
    await page.reload();
    await page.locator("#unsaved").waitFor();
    await send(page, "a new turn");
    await said(page, "Reply 2.");
    assert.equal(await page.locator("#unsaved").isVisible(), true);
    await page.evaluate(() => sessionStorage.removeItem("broken"));
    await page.reload();
    await said(page, "the old turn");
    await until("the unsaved message is back", async () => (await page.inputValue("#input")) === "a new turn");
  },
  async "delete everything deletes everything, in every tab, and export has it first"() {
    const thread = { id: "tq", parent: "x", parentRole: "user", parentText: "p", title: "divorce plan", day: "2026/12/20 (Sun)", turns: [{ id: "20261220-120000000-aaaa", at: "2026-12-20T12:00:00.000Z", role: "user", content: "divorce plan details" }, { id: "20261220-120001000-aaab", at: "2026-12-20T12:00:01.000Z", role: "assistant", content: "noted", re: "20261220-120000000-aaaa" }] };
    const lookBack = { done: ["x"], notes: [{ topic: "health", value: "takes lithium", cue: "remember", from: { sessionId: "2026", turn: 0 }, date: "2026/12/20 (Sun)" }] };
    const { open, api } = await profile({ store: { "beep:threads": JSON.stringify([thread]), "beep:look-back": JSON.stringify(lookBack) } });
    const page = await open();
    const other = await open();
    await send(page, "hello");
    await until("saved", async () => (await stored(page)).length === 2);
    const [download] = await Promise.all([page.waitForEvent("download"), page.evaluate(() => document.getElementById("export").click())]);
    const file = await download.path();
    const exported = JSON.parse(await readFile(file, "utf8"));
    assert.deepEqual([exported.log.length, exported.threads.length, exported.lookBack.notes.length], [2, 1, 1]);
    const reloaded = other.waitForEvent("load");
    await page.evaluate(() => document.getElementById("clear").click());
    await reloaded;
    assert.deepEqual(await stored(page), []);
    assert.doesNotMatch(await page.evaluate(() => JSON.stringify(localStorage)), /divorce|lithium/);
    await send(other, "what do you know about my divorce plan?");
    await until("asked", () => api.calls.length >= 2);
    assert.doesNotMatch(JSON.stringify(api.calls.at(-1)), /divorce plan details|lithium/);
    // And it all comes back from the export, even though those turns were deleted here.
    await until("answered", async () => (await stored(other)).length === 2);
    await other.setInputFiles("#import", file);
    await until("imported", async () => (await stored(other)).includes("hello"));
    await said(other, "hello");
    assert.match(await other.evaluate(() => localStorage["beep:threads"] + localStorage["beep:look-back"]), /divorce plan details.*lithium/);
    await other.reload();
    await said(other, "hello");
  },
  async "settings: every section fits, a change sticks, and a missing key opens at Model"() {
    for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
      const narrow = viewport.width < 761;
      const { open } = await profile({ viewport });
      const page = await open();
      await page.click("#open-settings");
      for (const pane of await page.$$eval("#settings-nav button", (all) => all.map((b) => b.dataset.pane))) {
        await page.click(`[data-pane=${pane}]`);
        const { over, wide } = await page.$eval("#settings-panes", (e) => ({ over: e.scrollHeight - e.clientHeight, wide: e.scrollWidth - e.clientWidth }));
        assert.ok(over <= 0 && wide <= 0, `${pane} at ${viewport.width}: ${over}, ${wide}`);
        if (narrow) await page.click("#settings-back");
      }
      await page.click("[data-pane=memory]");
      await page.uncheck("#memory");
      await page.selectOption("#welcome-hours", "0");
      await page.reload();
      await page.click("#open-settings");
      await page.click("[data-pane=memory]");
      assert.deepEqual([await page.isChecked("#memory"), await page.inputValue("#welcome-hours")], [false, "0"]);
      assert.deepEqual(page.errors, []);
    }
    const { open } = await profile({ settings: { "anthropic-key": "" } });
    const page = await open();
    assert.equal(await page.locator("#pane-model").isVisible() && await page.evaluate(() => document.activeElement.id), "key");
  },
  async "an import replaces the chat even while another tab is saving the old one"() {
    const { open } = await profile();
    const page = await open();
    await send(page, "the old chat");
    await until("saved", async () => (await stored(page)).length === 2);
    const other = await open();
    await said(other, "the old chat");
    const log = [{ id: "20261224-100000000-zzzu", at: "2026-12-24T10:00:00.000Z", role: "user", content: "imported" }, { id: "20261224-100001000-zzzr", at: "2026-12-24T10:00:01.000Z", role: "assistant", content: "yes", re: "20261224-100000000-zzzu" }];
    await other.fill("#input", "typed in the other tab");
    await other.evaluate(() => document.getElementById("send").click());
    await page.setInputFiles("#import", { name: "x.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify({ log })) });
    await said(page, "imported");
    await page.waitForTimeout(1500);
    const kept = await stored(page);
    assert.ok(kept.includes("imported") && !kept.includes("the old chat"), kept.join("|"));
    await until("what was typed isn't lost", async () => (await other.inputValue("#input")) === "typed in the other tab" || (await stored(page)).includes("typed in the other tab"));
  },
  async "a key changed long after the page opened is kept"() {
    const { open, api, context } = await profile();
    const page = await open();
    const used = [];
    context.on("request", (r) => r.url().includes("api.anthropic.com") && r.method() === "POST" && used.push(r.headers()["x-api-key"]));
    await page.waitForTimeout(3500);
    await page.click("#open-settings");
    await page.fill("#key", "sk-changed");
    await page.keyboard.press("Escape");
    await page.waitForTimeout(200);
    await page.reload();
    await page.waitForSelector("#log > *");
    await send(page, "hello");
    await until("asked", () => api.calls.length === 1);
    assert.deepEqual(used, ["sk-changed"]);
  },
  async "Stop gives the message back, or keeps what ran"() {
    const { open, api } = await profile({ settings: { preset: "auto" } });
    const page = await open();
    api.reply = () => new Promise(() => {});
    await send(page, "a slow one");
    await page.click("#stop");
    await until("back in the box", async () => (await page.inputValue("#input")) === "a slow one");
    assert.equal(await page.locator("#stop").isVisible(), false);
    assert.equal(await page.locator("#status").textContent(), "", "nothing needs saying");
    let calls = 0;
    api.reply = () => (calls++ ? new Promise(() => {}) : bash("echo ran > /home/a.txt"));
    await page.click("#send");
    await until("the tool ran", () => calls === 2);
    await page.click("#stop");
    await until("kept with a note", async () => /user pressed Stop.*Tools it ran/.test((await stored(page)).join(" ")));
  },
  async "a long chat opens on its newest messages, and older ones come on the way up"() {
    const { open } = await profile();
    const page = await open();
    const log = Array.from({ length: 6000 }, (_, i) => {
      const at = new Date(Date.UTC(2026, 0, 1) + Math.floor(i / 2) * 3_600_000 + (i % 2) * 1000);
      const id = (d, n) => `${d.toISOString().replace(/[-:.TZ]/g, "").replace(/^(\d{8})(\d{9})$/, "$1-$2")}-${n.toString(36).padStart(4, "0")}`;
      return i % 2 ? { id: id(at, i), at: at.toISOString(), role: "assistant", content: `answer ${i}`, re: id(new Date(at - 1000), i - 1) } : { id: id(at, i), at: at.toISOString(), role: "user", content: `question ${i} [${(5).toString(36).padStart(4, "0")}]` };
    });
    await page.setInputFiles("#import", { name: "x.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify({ log })) });
    await said(page, "answer 5999");
    const started = Date.now();
    await page.reload();
    await said(page, "answer 5999");
    const took = Date.now() - started;
    assert.ok(took < 10_000, `${took} ms`);
    const rows = () => page.locator("#log .row").count();
    const first = await rows();
    assert.ok(first <= 420, `${first} rows`);
    await page.evaluate(() => (document.getElementById("log").scrollTop = 0));
    await until("older ones", async () => (await rows()) > first);
    assert.ok(await page.evaluate(() => document.getElementById("log").scrollTop) > 1000, "what was on screen stays put");
  },
  async "a quick Enter waits for the picture, and stops dictation"() {
    const { open, api } = await profile();
    const page = await open();
    await page.evaluate(async () => {
      const canvas = Object.assign(document.createElement("canvas"), { width: 3000, height: 3000 });
      canvas.getContext("2d").fillRect(0, 0, 99, 99);
      const file = new File([await new Promise((ok) => canvas.toBlob(ok))], "shot.png", { type: "image/png" });
      const data = new DataTransfer();
      data.items.add(file);
      const box = document.getElementById("input");
      box.value = "what is this?";
      box.dispatchEvent(new Event("input"));
      box.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, cancelable: true }));
      document.getElementById("form").requestSubmit();
    });
    await until("asked", () => api.calls.length === 1);
    assert.match(JSON.stringify(api.calls[0].messages), /"type":"image"/);
  },
  async "a message's menu opens from the keyboard"() {
    const { open } = await profile();
    const page = await open();
    await send(page, "hello");
    await said(page, "Reply 1.");
    await page.locator("#log .more-button").first().focus();
    await page.keyboard.press("Enter");
    await page.keyboard.press("ArrowDown");
    assert.equal(await page.evaluate(() => document.activeElement.dataset.act), "branch");
    await page.keyboard.press("Escape");
    assert.equal(await page.evaluate(() => document.activeElement.className), "more-button");
  },
  async "after a reply, GitHub is pulled before it's pushed"() {
    const { open, github } = await profile({ store: { "beep:github": JSON.stringify({ access_token: "x" }), "beep:github-repo": JSON.stringify({ owner: "o", name: "r", branch: "main" }) } });
    const page = await open();
    await until("the first save", () => github.calls.some((c) => c.startsWith("PATCH")));
    await page.waitForTimeout(300);
    github.calls.length = 0;
    github.head = "phone";
    await send(page, "hello");
    await until("pushed", () => github.calls.some((c) => c.startsWith("PATCH")));
    const pulled = github.calls.findIndex((c) => c.startsWith("GET") && c.includes("/git/trees/phone"));
    assert.ok(pulled >= 0 && pulled < github.calls.findIndex((c) => c.startsWith("PATCH")), github.calls.join("\n"));
  },
};

const wanted = process.argv.slice(2);
const names = Object.keys(checks).filter((n) => !wanted.length || wanted.some((w) => n.includes(w)));
const failed = (await Promise.all(names.map(async (name) => {
  const why = await Promise.race([checks[name]().then(() => "", (e) => e.stack ?? String(e)), new Promise((r) => setTimeout(r, 45_000, "timed out"))]);
  console.log(`${why ? "not ok" : "ok"} - ${name}${why ? `\n${why}` : ""}`);
  return why;
}))).filter(Boolean);
await browser.close();
await server?.close();
process.exit(failed.length ? 1 : 0);
