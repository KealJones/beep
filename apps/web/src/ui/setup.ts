// First-run setup: three short steps that borrow Settings' own live parts.

import * as Demo from "../demo.ts";
import * as P from "../permissions.ts";
import * as GH from "../github.ts";
import * as Telemetry from "../telemetry.ts";
import { chatLog, config, ghEnv } from "../state.ts";
import { $, action, btn, el, hint, input, keyInput, settings } from "./dom.ts";
import { missing, preset, providerSelect, telemetryBox } from "./settings.ts";
import { renderGitHub } from "./github.ts";
import { startDemo } from "./demo.ts";

export const SETUP_KEY = "beep:setup-done";
export const setup = $<HTMLDialogElement>("setup");
const setupBody = $("setup-body");
/** Parts of Settings moved into the current step, each with a marker where it goes back. */
const borrowed: [Element, Comment][] = [];
const borrow = (...nodes: Element[]) => nodes.map((n) => {
  const mark = new Comment();
  n.before(mark);
  borrowed.push([n, mark]);
  return n;
});
const giveBack = () => borrowed.splice(0).forEach(([n, mark]) => mark.replaceWith(n));

/** One big tappable option; picking it presses it and clears its siblings. */
function option(title: string, text: string, pressed: boolean, onPick: () => void) {
  const b = btn("choice");
  b.append(el("b", "", title), el("span", "", text));
  b.setAttribute("aria-pressed", String(pressed));
  b.addEventListener("click", () => {
    b.parentElement?.querySelectorAll(".choice").forEach((c) => c.setAttribute("aria-pressed", String(c === b)));
    onPick();
  });
  return b;
}
/** The setup's way into the demo: tagged so it reads as one, not as a third way to run Beep. */
function demoOption() {
  const b = option("Try the demo first", `No key needed: a made-up month of chats about a pottery shop, answered by Claude Haiku 5.5 on my dime. ${Demo.DEMO_MESSAGES} messages.`, false, () => void startDemo());
  b.classList.add("demo-choice");
  b.querySelector("b")!.append(" ", el("span", "demo-tag", "Demo"));
  // Today's messages already used (from this network, even in a cleared browser): the option stays, closed.
  void Demo.demoStatus().then((left) => {
    if (left !== 0) return;
    b.disabled = true;
    b.querySelector("span:not(.demo-tag)")!.textContent = "Sorry, you're out of demo messages for today. Use your own Claude key, or the free on-device model, above.";
  });
  return b;
}
const choices = (...items: HTMLElement[]) => {
  const d = el("div", "choices");
  d.append(...items);
  return d;
};

function setupStep(n: number) {
  giveBack();
  const more = el("div", "setup-more");
  const nav = el("div", "setup-nav");
  const back = n > 1 ? action("Back", () => setupStep(n - 1)) : el("span");
  // What still stops this step, if anything; Next says it instead of moving on.
  let blocker = (): string => "";
  const why = el("p", "hint setup-why");
  why.setAttribute("role", "status");
  const next = action(n < 3 ? "Next" : "Start chatting", () => {
    why.textContent = blocker();
    if (!why.textContent) return n < 3 ? setupStep(n + 1) : finishSetup();
    setupBody.querySelector<HTMLElement>(".setup-more input:not([type=hidden]), .setup-more button")?.focus();
  }, true);
  nav.append(back, next);
  const head = (title: string, text: string) => [el("p", "step", `Step ${n} of 3`), Object.assign(el("h2", "", title), { id: "setup-title" }), hint(text)];

  if (n === 1) {
    const pick = (id: string) => {
      providerSelect.value = id;
      providerSelect.dispatchEvent(new Event("change"));
      giveBack();
      more.replaceChildren(...borrow(...(id === "local" ? [$("provider-note"), $("local-row")] : [$("provider-note"), $("key-field"), $("spend-cap").closest(".set")!, $("spent")])));
    };
    const local = preset().kind === "local";
    setupBody.replaceChildren(
      ...head("How should Beep think?", "You can change any of this later in Settings."),
      choices(
        option("Claude", "The best answers. Each message and its packet go to Anthropic on your API key, paid per message.", !local, () => pick("anthropic")),
        option("On this device (LFM3)", "Free and private: a small model that runs in this browser. A one-time 1 GB download, and slower.", local, () => pick("local")),
        ...(Demo.DEMO_URL && !chatLog.length ? [demoOption()] : []),
      ),
      more, why, nav,
    );
    pick(local ? "local" : "anthropic");
    blocker = () => missing().replace(" in Settings", "");
  } else if (n === 2) {
    const signedIn = GH.signedIn(ghEnv);
    let github = signedIn;
    blocker = () => (github && !(GH.signedIn(ghEnv) && GH.savedRepo(ghEnv)) ? "Finish connecting GitHub, or pick Only in this browser." : "");
    setupBody.replaceChildren(
      ...head("Where should your chats live?", "Either way, Beep keeps everything and never compacts."),
      choices(
        option("On GitHub", "In a private repo of yours, so you can pick up on any device, and Beep can work on your repos.", signedIn, () => {
          github = true;
          renderGitHub();
          more.replaceChildren(...borrow($("gh")));
        }),
        option("Only in this browser", "Your chat history stays in this browser, and Beep gets no GitHub access.", !signedIn, () => ((github = false), giveBack(), more.replaceChildren())),
      ),
      more, why, nav,
    );
    if (signedIn) more.replaceChildren(...borrow($("gh")));
  } else {
    const personal = config.get<boolean>("remember-personal") === true;
    const parts: Node[] = [
      ...head("A few choices", "All of these are in Settings too."),
      el("p", "q", "Remember personal topics?"),
      hint("Health, religion, politics and the like. Off: it saves them only when you ask."),
      choices(
        option("No, only when I ask", "", !personal, () => config.set("remember-personal", false)),
        option("Yes", "", personal, () => config.set("remember-personal", true)),
      ),
      el("p", "q", "What can it do without asking?"),
      choices(...(Object.entries(P.PRESETS) as [string, string][]).map(([id, label]) =>
        option(label, id === "risky" ? "Asks before deleting or overwriting files, or installing packages." : id === "ask" ? "Asks before every tool call." : "Still asks before posting to GitHub as you, or loosening a setting.", config.get<string>("preset") === id, () => config.set("preset", id)))),
    ];
    if (Telemetry.configured) {
      const box = Object.assign(el("input"), { type: "checkbox", checked: telemetryBox.checked }) as HTMLInputElement;
      box.addEventListener("change", () => {
        telemetryBox.checked = box.checked;
        telemetryBox.dispatchEvent(new Event("change"));
      });
      const label = el("label", "check");
      label.append(box, " Send anonymous crash and usage reports");
      parts.push(label, hint("Never your messages, replies or files. Off sends nothing."));
    }
    setupBody.replaceChildren(...parts, nav);
  }
  next.focus();
}

export function openSetup() {
  setupStep(1);
  setup.showModal();
}
function finishSetup() {
  setup.close();
}
setup.addEventListener("close", () => {
  giveBack();
  localStorage.setItem(SETUP_KEY, "1");
  keyInput.type = "password";
  input.focus();
});
$("rerun-setup").addEventListener("click", () => (settings.close(), openSetup()));
