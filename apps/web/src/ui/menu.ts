// A message's menu: branch, copy, read aloud and delete.

import * as T from "../threads.ts";
import * as GH from "../github.ts";
import { chatLog, forget, ghEnv, replying, saveChat, threads } from "../state.ts";
import { $, log, narrow, sidebar } from "./dom.ts";
import { renderLog } from "./transcript.ts";
import { showThread } from "./thread.ts";
import { renderSidebar, setSidebar } from "./sidebar.ts";
import { readAloud } from "./voice.ts";

// A message's menu: its "…" button, a long press, or a right-click on a computer.
const menu = $("menu");
let menuText = "";
let menuSource = "";
let menuRow: HTMLElement | null = null;
let menuFrom: HTMLElement | undefined;
export function openMenu(bubble: HTMLElement, x: number, y: number, from?: HTMLElement) {
  menuFrom = from;
  // Read-aloud takes the rendered text; Copy and "Branch from here" take the markdown source, so links and code survive.
  menuText = bubble.innerText;
  menuRow = bubble.closest<HTMLElement>(".row");
  menuSource = (menuRow?.dataset.key && T.turnText(chatLog, menuRow.dataset.key)) ?? menuText;
  // What was said between tool calls isn't a turn of its own, so there's nothing to branch from.
  menu.querySelector<HTMLElement>('[data-act="branch"]')!.hidden = !menuRow?.dataset.key;
  // Only the main chat's own messages, and not while a reply is on its way.
  menu.querySelector<HTMLElement>('[data-act="delete"]')!.hidden = replying() || !chatLog.some((t) => t.id === menuRow?.dataset.key);
  menu.hidden = false;
  menu.style.left = `${Math.max(8, Math.min(x, innerWidth - menu.offsetWidth - 8))}px`;
  menu.style.top = `${Math.max(8, Math.min(y, innerHeight - menu.offsetHeight - 8))}px`;
  (menu.querySelector("button") as HTMLButtonElement).focus();
}
const closeMenu = () => (menu.hidden = true);
let press: { timer: ReturnType<typeof setTimeout>; x: number; y: number } | undefined;
log.addEventListener("pointerdown", (e) => {
  const bubble = (e.target as HTMLElement).closest<HTMLElement>(".row:not(.typing-row) .bubble");
  if (!bubble || e.pointerType === "mouse") return;
  press = { x: e.clientX, y: e.clientY, timer: setTimeout(() => openMenu(bubble, e.clientX, e.clientY), 500) };
});
const cancelPress = () => press && clearTimeout(press.timer);
log.addEventListener("pointerup", cancelPress);
log.addEventListener("pointercancel", cancelPress);
log.addEventListener("pointermove", (e) => press && Math.hypot(e.clientX - press.x, e.clientY - press.y) > 10 && cancelPress());
log.addEventListener("contextmenu", (e) => {
  const bubble = (e.target as HTMLElement).closest<HTMLElement>(".row:not(.typing-row) .bubble");
  if (!bubble) return;
  e.preventDefault();
  openMenu(bubble, e.clientX, e.clientY);
});
document.addEventListener("pointerdown", (e) => !menu.contains(e.target as Node) && closeMenu());
document.addEventListener("keydown", (e) => {
  if (menu.hidden) return e.key === "Escape" && narrow.matches && sidebar.classList.contains("open") ? (setSidebar(false), $("open-side").focus()) : undefined;
  if (e.key === "Escape") return closeMenu(), menuFrom?.focus();
  const step = { ArrowDown: 1, ArrowUp: -1 }[e.key];
  if (!step) return;
  e.preventDefault();
  const items = [...menu.querySelectorAll<HTMLElement>("button:not([hidden])")];
  items.at((items.indexOf(document.activeElement as HTMLElement) + step) % items.length)!.focus();
});
log.addEventListener("scroll", closeMenu);
menu.addEventListener("click", (e) => {
  const act = (e.target as HTMLElement).closest<HTMLElement>("[data-act]")?.dataset.act;
  closeMenu();
  if (act === "branch" && menuRow?.dataset.key) {
    const key = menuRow.dataset.key;
    // Opens an existing open branch off this message, or starts a new one (kept once its first reply is back).
    showThread(threads.find((t) => t.parent === key && !t.wrap) ?? T.newThread(key, menuRow.classList.contains("user") ? "user" : "assistant", menuSource));
  }
  if (act === "copy") void navigator.clipboard.writeText(menuSource);
  const turn = act === "delete" && chatLog.find((t) => t.id === menuRow?.dataset.key);
  if (turn) {
    const repo = GH.signedIn(ghEnv) && GH.savedRepo(ghEnv) ? " Your GitHub repo still has it." : "";
    if (!confirm(`Delete this message from this browser? Beep won't see it again, and forgets the notes it made from that stretch of chat.${repo} This can't be undone.`)) return;
    forget([turn]);
    saveChat();
    renderLog();
    renderSidebar();
  }
  if (act === "read") readAloud(menuText);
});
