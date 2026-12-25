// The page's own elements, and the small helpers every screen builds with.

import { renderMarkdown } from "../markdown.ts";

export const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
export const app = document.querySelector<HTMLElement>(".app")!;
export const log = $("log");
export const form = $<HTMLFormElement>("form");
export const input = $<HTMLTextAreaElement>("input");
export const send = $<HTMLButtonElement>("send");
export const status = $("status");
export const callState = $("call-state");
export const keyInput = $<HTMLInputElement>("key");
export const modelSelect = $<HTMLSelectElement>("model");
export const settings = $<HTMLDialogElement>("settings");
export const sidebar = $("sidebar");
export const scrim = $("scrim");
export const search = $<HTMLInputElement>("search");

export const hint = (text: string) => el("p", "hint", text);
export const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));
export const actions = (...nodes: Node[]) => {
  const d = el("div", "gh-actions");
  d.append(...nodes);
  return d;
};
export const action = (text: string, onClick: () => void, primary = false) => {
  const b = btn(primary ? "primary" : "", text);
  b.addEventListener("click", onClick);
  return b;
};
export const away = (text: string, href: string, primary = false) => Object.assign(el("a", `button${primary ? " primary" : ""}`, text), { href, target: "_blank", rel: "noopener" });

export const narrow = matchMedia("(max-width: 760px)");

export const MORE = `<svg viewBox="0 0 24 24"><path d="M5 12h.01M12 12h.01M19 12h.01"/></svg>`;
const CLOSE = `<svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"/></svg>`;
export const BIN = `<svg viewBox="0 0 24 24"><path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/></svg>`;
export const PENCIL = `<svg viewBox="0 0 24 24"><path d="M4 20h4L19 9l-4-4L4 16v4zM14 6l4 4"/></svg>`;

export function el(tag: string, className = "", text = "") {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

export const btn = (className = "", text = "") => Object.assign(el("button", className, text), { type: "button" }) as HTMLButtonElement;

/** Message markdown as DOM. markdown.ts keeps raw HTML off, so nothing in a message can inject markup. */
export function richText(text: string) {
  const template = document.createElement("template");
  template.innerHTML = renderMarkdown(text);
  return template.content;
}

export const TOOLS_ICON = `<path d="M4 17l6-5-6-5M12 19h8"/>`;

/** A small card over a composer. News fades by itself; a problem stays until it's closed or the next message goes. */
export function notify(box: HTMLElement, text: string, news = false) {
  box.replaceChildren();
  box.classList.toggle("news", news);
  if (!text) return;
  const words = el("span", "", text);
  const close = btn("icon");
  close.setAttribute("aria-label", "Dismiss");
  close.innerHTML = CLOSE;
  close.addEventListener("click", () => box.replaceChildren());
  box.append(words, close);
  if (news) setTimeout(() => words.isConnected && box.replaceChildren(), 6000);
}
export function setStatus(text: string, news = false) {
  notify(status, text, news);
}
/** What went wrong with a send, in words: a browser says only "Failed to fetch" or "Load failed" when it can't connect. */
export const sendError = (err: unknown) => (err instanceof TypeError && /fetch|load failed|network/i.test(err.message) ? "Couldn't connect. Check your internet, then send again." : errText(err));
