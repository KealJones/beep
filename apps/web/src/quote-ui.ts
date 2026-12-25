// Replying to parts of a message, on the page. Selecting text in a message offers Reply; that puts the passage in the
// composer as a card with its own box, so several can go in one message and nothing covers the chat.

import { compose, takeApart, tidy, type Part } from "./quote.ts";

const make = <K extends keyof HTMLElementTagNameMap>(tag: K, props: object = {}, ...children: (Node | string)[]) => {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
};
const CLOSE = `<svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"/></svg>`;
const touch = matchMedia("(hover: none)");
/** Where Enter adds a line instead of sending, as in main.ts's message boxes. */
const narrow = matchMedia("(max-width: 760px)");

/** One composer's cards, over its text box. `onChange` runs when any come, go or change. */
export function quoter(log: HTMLElement, box: HTMLTextAreaElement, tray: HTMLElement, onChange: () => void) {
  const cards: { part: Part; row: HTMLElement; note: HTMLTextAreaElement; at?: Range }[] = [];
  const pill = make("button", { type: "button", className: "reply-pill", hidden: true }, "Reply");
  tray.after(pill);
  const mark = () => {
    // The passages being answered stay marked in the chat. Older browsers don't have highlights, and do without.
    if (!globalThis.CSS?.highlights) return;
    CSS.highlights.set(`replying-${log.id}`, new Highlight(...cards.flatMap((c) => c.at ?? [])));
  };
  const changed = () => {
    tray.hidden = !cards.length;
    mark();
    onChange();
  };
  const grow = (note: HTMLTextAreaElement) => {
    note.style.height = "auto";
    note.style.height = `${note.scrollHeight}px`;
  };
  function add(part: Part, at?: Range) {
    const note = make("textarea", { rows: 1, value: part.note, placeholder: "Reply to this part" });
    note.setAttribute("aria-label", `Your reply to “${part.quote.slice(0, 80)}”`);
    const remove = make("button", { type: "button", className: "icon" });
    remove.setAttribute("aria-label", "Remove this quote");
    remove.innerHTML = CLOSE;
    const card = { part, note, at, row: make("div", { className: "quote-card" }, make("blockquote", { textContent: part.quote }), remove, note) };
    remove.addEventListener("click", () => {
      cards.splice(cards.indexOf(card), 1);
      card.row.remove();
      changed();
      (cards.at(-1)?.note ?? box).focus();
    });
    note.addEventListener("input", () => {
      part.note = note.value;
      grow(note);
      onChange();
    });
    // The same keys as the message box under it.
    note.addEventListener("keydown", (e) => {
      if (e.key !== "Enter" || e.shiftKey || e.isComposing || narrow.matches) return;
      e.preventDefault();
      box.form!.requestSubmit();
    });
    cards.push(card);
    tray.append(card.row);
    changed();
    grow(note);
    return card;
  }

  /** The selection, when it's inside one message of this log. */
  function picked(): Range | undefined {
    const s = getSelection();
    if (!s?.rangeCount || s.isCollapsed) return undefined;
    const range = s.getRangeAt(0);
    const bubble = (n: Node) => (n instanceof Element ? n : n.parentElement)?.closest(".bubble");
    // Selecting to a paragraph's end can stop at the very start of what follows the bubble, so the start decides.
    const home = bubble(range.startContainer);
    return home && log.contains(home) && !home.closest(".pending, .typing-row") && s.toString().trim() ? range : undefined;
  }
  function reply(range = picked()) {
    if (!range) return;
    const home = (range.startContainer instanceof Element ? range.startContainer : range.startContainer.parentElement)!.closest(".bubble");
    pill.hidden = true;
    if (!home) return; // the chat was redrawn under it
    const own = range.cloneRange();
    if (!home.contains(own.endContainer)) own.setEnd(home, home.childNodes.length);
    getSelection()!.removeAllRanges();
    getSelection()!.addRange(own);
    const quote = tidy(getSelection()!.toString());
    getSelection()!.removeAllRanges();
    home.classList.remove("picking");
    if (quote) add({ quote, note: "" }, own).note.focus();
  }
  // The passage is held from before the tap: a phone may clear the selection when something outside it is tapped.
  let held: Range | undefined;
  let pressing = false;
  for (const type of ["pointerdown", "mousedown"]) pill.addEventListener(type, (e) => ((pressing = true), e.preventDefault()));
  document.addEventListener("pointercancel", () => (pressing = false));
  document.addEventListener("click", (e) => e.target !== pill && (pressing = false));
  pill.addEventListener("click", () => {
    pressing = false;
    reply(held);
  });
  let settle: ReturnType<typeof setTimeout> | undefined;
  document.addEventListener("selectionchange", () => {
    if (pressing) return;
    clearTimeout(settle);
    if (!picked()) {
      log.querySelector(".picking")?.classList.remove("picking");
      return void (pill.hidden = true);
    }
    settle = setTimeout(() => {
      const range = picked();
      if (!range) return void (pill.hidden = true);
      held = range.cloneRange();
      pill.hidden = false;
      // On a touch screen it stays over the composer, clear of the phone's own menu; else it's under the selection.
      if (touch.matches) return void pill.removeAttribute("style");
      const at = [...range.getClientRects()].at(-1) ?? range.getBoundingClientRect();
      const left = Math.max(8, Math.min(at.right - pill.offsetWidth / 2, innerWidth - pill.offsetWidth - 8));
      const top = Math.min(at.bottom + 6, innerHeight - pill.offsetHeight - 8);
      Object.assign(pill.style, { position: "fixed", right: "auto", left: `${left}px`, top: `${top}px`, transform: "none" });
    }, 150);
  });
  log.addEventListener("scroll", () => touch.matches || (pill.hidden = true), { passive: true });

  return {
    get size() {
      return cards.length;
    },
    /** From a message's menu: what's selected in it, else all of it. On a touch screen all of it is selected first, to narrow down. */
    replyTo(bubble: HTMLElement) {
      const now = picked();
      if (now && bubble.contains(now.startContainer)) return reply(now);
      const all = document.createRange();
      all.selectNodeContents(bubble);
      if (!touch.matches) return reply(all);
      bubble.classList.add("picking");
      getSelection()!.removeAllRanges();
      getSelection()!.addRange(all);
    },
    /** The message to send, with these quotes and `rest`. */
    message: (rest: string) => compose(cards.map((c) => c.part), rest),
    clear() {
      cards.splice(0).forEach((c) => c.row.remove());
      changed();
    },
    /** Puts a message that didn't go out back: its quotes as cards. Returns the rest, for the box. */
    restore(message: string): string {
      const { parts, rest } = takeApart(message);
      for (const p of parts) add(p);
      return rest;
    },
  };
}
