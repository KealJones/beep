// Demo mode's own parts of the page: the made-up chat, the card under it, feedback, and the end of it.

import { rebuildLedger } from "@beep/core";
import * as Demo from "../demo.ts";
import * as Files from "../files.ts";
import * as R from "../remembered.ts";
import { clearFiles, seedRepo } from "../tools.ts";
import * as Telemetry from "../telemetry.ts";
import { chatLog, config, demoOn, forget, logOpened, lookBack, saveChat, saveLookBack, saveOffers, setOffers } from "../state.ts";
import { $, btn, el, input, log, setStatus } from "./dom.ts";
import { renderLog } from "./transcript.ts";
import { sync } from "./composer.ts";
import { renderSidebar } from "./sidebar.ts";
import { setup } from "./setup.ts";

/** Demo mode: the made-up chat goes in, the banner shows, and setup closes. */
export async function startDemo() {
  await logOpened;
  const { log: seeded, lookBack: lb } = Demo.demoChat();
  await seedRepo(Demo.DEMO_REPO, Demo.DEMO_FILES, "Kiln & Co: the site so far", { name: "Kiln & Co", email: "hello@kilnandco.studio" }).catch((e) => console.warn("demo repo", e));
  config.set("preset", "auto"); // The files are made up, so the demo doesn't stop to ask before editing them.
  chatLog.push(...seeded);
  R.mergeLookBack(lookBack, lb);
  saveLookBack();
  setOffers(rebuildLedger(chatLog, []));
  saveOffers();
  localStorage.setItem(Demo.DEMO_KEY, "1");
  saveChat();
  setup.close();
  renderLog();
  renderSidebar();
  renderDemo();
  input.value = "ok, go";
  sync();
  void Demo.demoStatus().then((left) => {
    if (left === undefined) return;
    Demo.syncDemoLeft(left);
    renderDemo();
    if (!Demo.demoLeft()) showDemoEnd();
  });
}
/** The demo's reminder: a card that rides along after the last message, so it scrolls away with the chat. */
const demoCard = el("section", "demo-card");
demoCard.setAttribute("aria-label", "About this demo");
{
  const tries = el("div", "demo-tries");
  for (const s of Demo.SUGGESTIONS) {
    const b = btn("demo-try");
    b.append(el("b", "", s.prompt), el("span", "", s.shows));
    b.addEventListener("click", () => ((input.value = s.prompt), sync(), input.focus()));
    tries.append(b);
  }
  demoCard.append(
    el("div", "demo-head"),
    demoAbout(el("p", "demo-about", "A made-up month of chats about a pottery shop and its little site, which it can edit. It runs on Claude Haiku 5.5 instead of Opus, because I'm paying for everyone's demo out of my own pocket. Haiku works well with Beep, but it's still Haiku and does Haiku things, so expect more slips than Beep on Opus. Give it (and me) a little grace :) Thank you! Enjoy, and let me know if you like it!")),
    el("p", "demo-hint", "Try one, then open the packet under your message to see what Beep sent:"),
    tries,
    feedbackForm(),
  );
}
/** After the first demo message the about text folds to one line; a tap opens it again. */
function demoAbout(p: HTMLElement): HTMLElement {
  p.tabIndex = 0;
  p.setAttribute("role", "button");
  const toggle = () => {
    p.classList.toggle("open");
    p.setAttribute("aria-expanded", String(p.classList.contains("open")));
  };
  p.addEventListener("click", toggle);
  p.addEventListener("keydown", (e) => (e.key === "Enter" || e.key === " ") && (e.preventDefault(), toggle()));
  return p;
}
/** "Leave feedback": a button that opens a rating, a note and an optional contact, sent to the demo worker. */
function feedbackForm(opened = false): HTMLElement {
  const box = el("div", "feedback");
  const open = btn("feedback-open", "Leave feedback");
  box.append(open);
  open.addEventListener("click", (e) => {
    let rating = "";
    const ratings = el("div", "feedback-ratings");
    ratings.setAttribute("role", "group");
    ratings.setAttribute("aria-label", "How was it?");
    for (const [value, label] of [["love", "😍 Love it"], ["like", "🙂 Like it"], ["meh", "😐 Meh"], ["nope", "👎 Not for me"]]) {
      const b = btn("feedback-rating", label);
      b.setAttribute("aria-pressed", "false");
      b.addEventListener("click", () => {
        rating = rating === value ? "" : value!;
        for (const o of ratings.children) o.setAttribute("aria-pressed", String(o === b && rating !== ""));
      });
      ratings.append(b);
    }
    const text = Object.assign(el("textarea", "") as HTMLTextAreaElement, { rows: 3, maxLength: 2000, placeholder: "What worked? What didn't? Anything Haiku got wrong?" });
    text.setAttribute("aria-label", "Your feedback");
    const contact = Object.assign(el("input", "") as HTMLInputElement, { type: "text", maxLength: 200, placeholder: "Email or @handle, if you'd like a reply (optional)" });
    contact.setAttribute("aria-label", "How to reach you (optional)");
    const status = el("span", "feedback-status");
    status.setAttribute("role", "status");
    const send = btn("primary", "Send");
    const cancel = btn("", "Cancel");
    cancel.addEventListener("click", () => box.replaceChildren(open));
    send.addEventListener("click", async () => {
      if (!rating && !text.value.trim()) return void (status.textContent = "Pick a rating or write something first.");
      send.disabled = true;
      status.textContent = "Sending…";
      const body = { rating: rating || undefined, text: text.value, contact: contact.value, used: Demo.DEMO_MESSAGES - Demo.demoLeft(), version: typeof __BEEP_VERSION__ === "string" ? __BEEP_VERSION__ : "" };
      const res = await fetch(Demo.FEEDBACK_URL!, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).catch(() => undefined);
      if (res?.ok) return box.replaceChildren(el("p", "feedback-thanks", "Got it, thank you! I read every one of these."));
      send.disabled = false;
      status.textContent = ((await res?.json().catch(() => undefined)) as { error?: string } | undefined)?.error ?? "That didn't send. Try again in a bit?";
    });
    const acts = el("div", "acts");
    acts.append(send, cancel, status);
    box.replaceChildren(ratings, text, contact, acts);
    // Opened by a tap, typing starts; opened on its own (the end card), no keyboard pops up.
    if (e.isTrusted) text.focus();
  });
  if (opened) open.click();
  return box;
}
// Every path that adds to the log appends, so the card just moves back to the end after each change.
let demoCardShown = false;
new MutationObserver(() => demoCardShown && log.lastElementChild !== demoCard && log.append(demoCard)).observe(log, { childList: true });
export function renderDemo() {
  $("leave-demo").hidden = !demoOn();
  const left = Demo.demoLeft();
  // Used up, the end card says the rest.
  demoCardShown = demoOn() && left > 0;
  if (!demoCardShown) return demoCard.remove();
  const about = demoCard.querySelector<HTMLElement>(".demo-about")!;
  const folded = left < Demo.DEMO_MESSAGES;
  about.classList.toggle("folded", folded);
  if (folded) about.setAttribute("aria-expanded", String(about.classList.contains("open")));
  else about.removeAttribute("aria-expanded");
  const meter = el("span", "demo-meter");
  meter.setAttribute("aria-hidden", "true");
  for (let i = 0; i < Demo.DEMO_MESSAGES; i++) meter.append(el("i", i < left ? "on" : ""));
  demoCard.firstElementChild!.replaceChildren(el("span", "demo-tag", "Demo"), el("span", "demo-model", "Claude Haiku 5.5"), meter, el("span", "demo-left", `${left} of ${Demo.DEMO_MESSAGES} messages left`));
  // Reading at the bottom stays at the bottom, so the card shows; scrolled up stays put.
  const pinned = log.scrollHeight - log.scrollTop - log.clientHeight < 40;
  log.append(demoCard);
  if (pinned) log.scrollTop = log.scrollHeight;
}
/** Ends the demo: the made-up chat and its files go, and setup starts over. */
async function leaveDemo() {
  await logOpened;
  forget([...chatLog]);
  // The chat, packets and ledger all live in this one IndexedDB store; awaited, so the reload can't beat it.
  await Files.clearFiles().catch(() => {});
  await clearFiles().catch(() => {});
  for (const k of Object.keys(localStorage)) if (k.startsWith("beep:") && k !== Telemetry.TELEMETRY_KEY) localStorage.removeItem(k);
  location.reload();
}
$("leave-demo").addEventListener("click", () => confirm("Leave the demo? This deletes the made-up chat and starts setup.") && void leaveDemo());
/** The demo's last word, once its messages are used up: a card in the chat like a permission ask, not an error. */
export function showDemoEnd() {
  // The end card says it all: the demo card and the refusal's error line go.
  renderDemo();
  setStatus("");
  if (log.querySelector(".demo-end")) return log.querySelector(".demo-end")!.scrollIntoView({ block: "center" });
  const card = el("div", "approval demo-end");
  card.setAttribute("role", "status");
  const acts = el("div", "acts");
  const own = btn("primary", "Use my own key or a local model");
  own.addEventListener("click", () => void leaveDemo());
  const star = Object.assign(el("a", "", "Star it on GitHub"), { href: "https://github.com/KealJones/beep", target: "_blank", rel: "noopener" });
  acts.append(own, star);
  card.append(
    el("b", "", "That's the demo!"),
    el("p", "", "Thanks for trying Beep. Sorry to cut you off, but inference is expensive af. If you liked it, star it on GitHub and give me a job at Anthropic."),
    el("p", "", "To keep going, use your own Claude API key or a free model that runs right on this device. That clears this made-up chat and starts setup."),
    acts,
    feedbackForm(true),
  );
  log.append(card);
  card.scrollIntoView({ behavior: "smooth", block: "end" });
}
