// The page itself in a real browser, on a built app with every network call faked: the ways a chat could lose or leak
// something. Run: evals/scripts/fetch-embedders.sh (once), npm run build -w @beep/web, npm run e2e [name …]

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { finish, LOOKS, profile, said, select, send, stored, tour, until } from "./page.mjs";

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
    assert.equal(await page.evaluate(() => document.activeElement.dataset.act), "read");
    await page.keyboard.press("Escape");
    assert.equal(await page.evaluate(() => document.activeElement.className), "more-button");
  },
  async "replying to parts: two quotes go in one message, and come back as quotes if it's stopped"() {
    const { open, api } = await profile();
    const page = await open();
    api.reply = () => [{ type: "text", text: "First point.\n\nAlways use tabs.\n\nThird point." }];
    await send(page, "thoughts?");
    await said(page, "Third point.");
    const pick = async (nth, note) => {
      await select(page, "#log .row.assistant .bubble p", nth);
      await page.locator("#log ~ form .reply-pill").waitFor();
      assert.ok((await page.locator("#log ~ form .reply-pill").boundingBox()).width < 100, "a small button by the selection");
      await page.click("#log ~ form .reply-pill");
      await page.keyboard.type(note);
    };
    await pick(0, "agreed");
    await pick(1, "no, spaces");
    assert.equal(await page.locator("#quotes .quote-card").count(), 2);
    await page.fill("#input", "and thanks");
    api.reply = () => new Promise(() => {});
    await page.locator("#quotes textarea").last().press("Enter");
    await until("sent", () => api.calls.length === 2);
    assert.equal(await page.locator("#quotes .quote-card").count(), 0);
    await page.click("#stop");
    await until("back as cards", async () => (await page.locator("#quotes .quote-card").count()) === 2);
    assert.equal(await page.locator("#quotes textarea").first().inputValue(), "agreed");
    api.reply = () => null;
    await page.click("#send");
    await said(page, "Reply 3.");
    const sent = (await stored(page)).at(-2);
    assert.equal(sent, "> First point.\n\nagreed\n\n> Always use tabs.\n\nno, spaces\n\nand thanks");
    assert.equal(await page.locator("#log .rule-chip").count(), 0, "a rule Beep wrote isn't pinned as the user's");
    assert.equal(await page.locator("#log .row.user .bubble blockquote").count(), 2);
    // From the keyboard: the menu's Reply quotes the whole message.
    await page.locator("#log .row.assistant .more-button").first().focus();
    await page.keyboard.press("Enter");
    await page.keyboard.press("Enter");
    assert.match(await page.locator("#quotes blockquote").textContent(), /First point[^]*Third point/);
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

// Every screen, scanned by axe for what WCAG 2.2 AA can check on its own: names, roles, contrast, target sizes.
const axe = await readFile(createRequire(import.meta.url).resolve("axe-core/axe.min.js"), "utf8");
for (const look of LOOKS)
  checks[`accessible: ${look.name}`] = async () => {
    const found = new Set();
    await tour(look, async (name, page) => {
      if (!(await page.evaluate(() => !!window.axe))) await page.evaluate(axe);
      const violations = await page.evaluate(async () => (await window.axe.run(document, { runOnly: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"] })).violations.flatMap((v) => v.nodes.map((n) => `${v.id}: ${n.target.join(" ")} (${n.any[0]?.message ?? v.help})`)));
      for (const v of violations) found.add(`${name}: ${v}`);
    });
    assert.deepEqual([...found], []);
  };

const wanted = process.argv.slice(2);
const names = Object.keys(checks).filter((n) => !wanted.length || wanted.some((w) => n.includes(w)));
const failed = [];
// Four at a time: with every check's pages open at once, the browser crashes on a small machine.
await Promise.all(Array.from({ length: 4 }, async () => {
  for (let name; (name = names.shift()); ) {
    const why = await Promise.race([checks[name]().then(() => "", (e) => e.stack ?? String(e)), new Promise((r) => setTimeout(r, 90_000, "timed out"))]);
    console.log(`${why ? "not ok" : "ok"} - ${name}${why ? `\n${why}` : ""}`);
    if (why) failed.push(name);
  }
}));
await finish(failed.length);
