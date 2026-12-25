// The main chat's log: turns with their packets, chips and tool calls, the reply on its way, and the asks waiting for a tap.

import { dayOf, extractRules, removeHook, saidIn, type LogTurn } from "@beep/core";
import { ATTACHED, replyText, rounds, type Ask, type Step } from "../chat.ts";
import * as Demo from "../demo.ts";
import * as T from "../threads.ts";
import * as Voice from "../voice.ts";
import * as GH from "../github.ts";
import * as Store from "../store.ts";
import * as R from "../remembered.ts";
import { downloadBlob, previewHtml } from "../tools.ts";
import { previewsIn, previewTarget } from "../preview.ts";
import { downloadsIn } from "../download.ts";
import { dayName } from "../topics.ts";
import { chatLog, demoOn, hooks, jobs, logReady, mutedRules, noteMarks, packets, refreshLoops, saveHooks, saveMuted, threads } from "../state.ts";
import { saveToGitHub } from "../sync.ts";
import { action, btn, el, log, MORE, narrow, richText, TOOLS_ICON } from "./dom.ts";
import { jobCard } from "./jobs.ts";
import { showSavedFiles } from "./attachments.ts";
import { showThread } from "./thread.ts";
import { markNote, setSidebar } from "./sidebar.ts";
import { remember } from "./settings.ts";
import { openMenu } from "./menu.ts";

/** An ask's Allow, Always allow (unless it asks every time) and Don't. */
export const askButtons = (ask: Ask, choose: (ok: boolean, always?: boolean) => void) => [
  action("Allow", () => choose(true), true),
  ...(ask.fresh ? [] : [action(ask.site ? `Always allow ${ask.site}` : "Always allow", () => choose(true, true))]),
  action("Don't", () => choose(false)),
];

/** Cards waiting for a tap, each with the log it belongs in now: a redraw or a closed side thread puts it back or moves it. */
const asks = new Set<{ row: HTMLElement; home: () => HTMLElement }>();
export const placeAsks = () => {
  for (const { row, home } of asks) {
    if (row.parentElement === home()) continue;
    home().append(row);
    home().scrollTop = home().scrollHeight;
  }
};
/**
 * Shows an ask as a card in a chat log and waits for a tap. "Always" saves the rule, so it's not asked again. A cancelled
 * turn counts as "Don't". It never takes the focus: someone still typing would answer it with their next space or Enter.
 */
export const approver = (home: () => HTMLElement, signal?: AbortSignal, from = "") => (ask: Ask) =>
  new Promise<boolean>((resolve) => {
    if (signal?.aborted) return resolve(false);
    const row = el("div", "row assistant");
    const card = el("div", "approval");
    card.append(el("b", "", from + ask.label));
    if (ask.detail) card.append(el("pre", "", ask.detail));
    const acts = el("div", "acts");
    const waiting = { row, home };
    const choose = (ok: boolean, always = false) => {
      if (!asks.delete(waiting)) return;
      const what = always ? remember(ask) : "";
      acts.replaceWith(el("div", "done", ok ? (always ? `Allowed, and won't ask again for ${what}.` : "Allowed.") : "Not allowed."));
      resolve(ok);
    };
    acts.append(...askButtons(ask, choose));
    card.append(acts);
    row.append(card);
    asks.add(waiting);
    placeAsks();
    signal?.addEventListener("abort", () => choose(false), { once: true });
  });

/** Jumps to a turn: in the main chat, or opens the side thread it's in. */
export function jumpAny(key: string) {
  // Keys are turn IDs; a key in "<session id>#<index>" form is a turn without one (a side thread's wrap-up line).
  const sessionId = key.slice(0, key.lastIndexOf("#"));
  const side = threads.find((t) => t.turns.some((x) => x.id === key) || T.threadSessionId(t) === sessionId);
  if (!side) return jumpTo(key);
  if (narrow.matches) setSidebar(false);
  showThread(side);
}

export function jumpTo(key: string) {
  const back = chatLog.length - chatLog.findIndex((t) => t.id === key);
  if (back <= chatLog.length && back > shownTurns) showEarlier(back + 20);
  const row = log.querySelector<HTMLElement>(`[data-key="${CSS.escape(key)}"]`);
  if (!row) return;
  if (narrow.matches) setSidebar(false);
  row.scrollIntoView({ behavior: "smooth", block: "center" });
  row.classList.add("flash");
  setTimeout(() => row.classList.remove("flash"), 1600);
}

/** A sent message waiting on its reply, rendered like the saved bubble it turns into. */
export function pendingBubble(message: string, voice = false) {
  const bubble = el("div", "bubble last");
  if (message) bubble.append(richText(voice ? Voice.unmarkWords(message) : message));
  else bubble.textContent = "(attached)";
  if (voice) markVoice(bubble);
  return bubble;
}

/** Puts the call mark at the start of the first line, inside the paragraph so it sits on the text's baseline. */
function markVoice(bubble: HTMLElement) {
  const first = bubble.firstElementChild;
  (first?.tagName === "P" ? first : bubble).prepend(waveform());
}

/** The mark on a message said on a call. */
function waveform() {
  const icon = el("span", "voice-mark");
  icon.setAttribute("role", "img");
  icon.setAttribute("aria-label", "Said on a call");
  icon.innerHTML = `<svg viewBox="0 0 24 24"><path d="M3 10v4M7 6v12M11 3v18M15 7v10M19 10v4"/></svg>`;
  return icon;
}

let lastDay = "";
let lastRow: HTMLElement | null = null;

export function addTurn(turn: LogTurn, animate: boolean) {
  const { role, content } = turn;
  const voice = role === "user" && !!turn.voice;
  log.querySelector(".empty")?.remove();
  // Calendar-day headers are display only; sessions (30-minute gaps) are what the packet uses.
  if (dayOf(turn) !== lastDay) {
    log.append(el("div", "day", dayName(dayOf(turn))));
    lastDay = dayOf(turn);
    lastRow = null;
  }
  // Consecutive bubbles from one side group like a text thread: only the last keeps its tail.
  if (lastRow?.classList.contains(role)) lastRow.querySelector(".bubble")?.classList.remove("last");
  const packet = packets[role === "user" ? turn.id : (turn.re ?? "")];
  // What the model said between tool calls comes first, a bubble each with the calls after it, then the reply.
  const steps = role === "assistant" ? packet?.steps : undefined;
  const said = steps?.some((s) => s.text) ? rounds(steps) : undefined;
  for (const r of said ?? []) log.append(roundRow(r).row);
  const row = el("div", `row ${role}`);
  row.dataset.key = turn.id;
  const bubble = el("div", `bubble last${animate ? "" : " still"}`);
  bubble.append(richText((said ? replyText(content, steps!) : voice ? Voice.unmarkWords(content) : content).replace(ATTACHED, "")));
  if (voice) markVoice(bubble);
  const more = btn("more-button");
  more.setAttribute("aria-label", "Message options");
  more.setAttribute("aria-haspopup", "menu");
  more.innerHTML = MORE;
  more.addEventListener("click", () => {
    const at = more.getBoundingClientRect();
    openMenu(bubble, at.left, at.bottom + 4, more);
  });
  const line = el("div", "line");
  line.append(bubble, more);
  row.append(line);
  if (ATTACHED.test(content)) showSavedFiles(row, Store.storeKeys(turn));
  if (packet && role === "user") {
    const empty = "Nothing older matched, so no packet went to the model, only the last reply and your message.";
    const parts = peek(`<path d="M21 16V8l-9-5-9 5v8l9 5 9-5zM3.3 7L12 12l8.7-5M12 22V12"/>`, GH.packetLabel(packet), packet.text || (packet.prefetch?.length ? "" : empty));
    // The calls made for the model before it saw the message, one row each with its query and result, under the block.
    if (packet.prefetch?.length) {
      const [chip, box] = parts as [HTMLElement, HTMLElement];
      const calls = toolCalls(packet.prefetch).parts[1]!;
      if (!packet.text) box.remove();
      chip.addEventListener("click", () => (calls.hidden = chip.getAttribute("aria-expanded") !== "true"));
      row.append(chip, ...(packet.text ? [box] : []), calls);
    } else row.append(...parts);
    // The demo points at the packet until it's been opened once: it's the whole idea.
    if (demoOn() && !localStorage.getItem(Demo.SEEN_PACKET_KEY)) {
      const chip = parts[0] as HTMLElement;
      const tip = el("p", "coach", "↑ That's the packet: everything Beep found in the old chats and handed Claude before it read your message. Tap it to read it.");
      chip.classList.add("coached");
      chip.addEventListener("click", () => {
        localStorage.setItem(Demo.SEEN_PACKET_KEY, "1");
        log.querySelectorAll(".coach").forEach((c) => c.remove());
        log.querySelectorAll(".coached").forEach((c) => c.classList.remove("coached"));
      }, { once: true });
      chip.after(tip);
    }
  }
  if (steps?.length && !said) row.append(...toolCalls(steps).parts);
  // Only the note's key matters for its chip, so its place in a session is left out.
  if (role === "assistant") for (const n of R.notesFromSteps(steps, turn.re ?? "", "", 0, "")) row.append(noteChip(n));
  // A rule the packet will pin from now on says so under the message, with undo, so a stray "always" can't stick unseen.
  if (role === "user") for (const rule of extractRules(content)) row.append(ruleChip(rule));
  if (role === "user") row.append(...hookChips(content));
  const branches = threads.filter((t) => t.parent === row.dataset.key && t.turns.length);
  for (const t of branches) {
    const chip = btn("replies", `${t.turns.length / 2} ${t.turns.length === 2 ? "reply" : "replies"} · ${t.title}`);
    chip.addEventListener("click", () => showThread(t));
    row.append(chip);
  }
  log.append(row);
  lastRow = row;
  for (const t of threads.filter((t) => t.wrap && t.after === row.dataset.key)) {
    log.append(recordCard(t));
    lastRow = null;
  }
  for (const j of jobs.list.filter((j) => j.after === row.dataset.key)) {
    log.append(jobCard(j));
    lastRow = null;
  }
}

/** "Remembered “topic: value” · Remove" under the reply that saved it, so a note never sticks unseen. */
export function noteChip(n: R.SavedNote) {
  const chip = btn("replies note-chip");
  chip.dataset.note = n.key;
  const show = () => {
    const value = noteMarks[n.key]?.value ?? n.value;
    chip.textContent = noteMarks[n.key]?.removed ? `Removed “${n.topic}: ${value}” from notes · Put it back` : `Remembered “${n.topic}: ${value}” · Remove`;
  };
  chip.addEventListener("click", () => markNote(n.key, !noteMarks[n.key]?.removed));
  chip.addEventListener("redraw", show);
  show();
  return chip;
}

export const ruleChipText = (rule: string) => (mutedRules.includes(rule) ? "Not a standing rule · Pin it" : "Pinned as a standing rule · Undo");
function ruleChip(rule: string) {
  const chip = btn("replies rule-chip");
  chip.dataset.rule = rule;
  chip.addEventListener("click", () => {
    const i = mutedRules.indexOf(rule);
    if (i >= 0) mutedRules.splice(i, 1);
    else mutedRules.push(rule);
    saveMuted();
  });
  chip.textContent = ruleChipText(rule);
  return chip;
}

/** The hooks made from a rule in this message: what each runs, one tap to turn it off (or back on), one to remove it. */
export function hookChips(content: string) {
  return hooks.filter((h) => saidIn(h.rule, content)).map((h) => {
    const wrap = el("div", "hook");
    const toggle = btn("replies");
    const remove = btn("replies", "Remove");
    const show = () => (toggle.textContent = `${h.off ? "Hook off" : "Hook"}: ${h.when} ${h.match}, runs ${h.run}${h.scope === "everywhere" ? "" : ` in ${h.scope}`} · ${h.off ? "Turn on" : "Turn off"}`);
    const changed = () => (saveHooks(), saveToGitHub());
    toggle.addEventListener("click", () => ((h.off ? delete h.off : (h.off = true)), changed(), show()));
    remove.addEventListener("click", () => {
      removeHook(hooks, h);
      changed();
      wrap.remove();
    });
    show();
    wrap.append(toggle, remove);
    return wrap;
  });
}

/** The part of a call's input its one-line label leaves out: a long command or code, whole. */
function fullInput(s: Step): string {
  const command = typeof s.input?.command === "string" ? s.input.command : "";
  if ((s.tool === "bash" || s.tool === "bash_code_execution") && command && !s.label.includes(command)) return `$ ${command}`;
  if (s.tool === "code_execution" && typeof s.input?.code === "string") return s.input.code;
  // Any other call shows the exact parameters it was made with.
  if (s.tool && s.tool !== "bash" && s.input && Object.keys(s.input).length) return `${s.tool} ${JSON.stringify(s.input)}`;
  return "";
}

/**
 * The ">_ N tool calls" chip under a bubble, opening a list with one row per call: the label, and its output behind
 * its own toggle. `update` redraws it in place as a live turn's calls start and finish, keeping open rows open.
 */
export function toolCalls(steps: readonly Step[]) {
  const chip = btn("packet-chip");
  chip.setAttribute("aria-expanded", "false");
  const list = el("div", "steps");
  list.hidden = true;
  chip.addEventListener("click", () => {
    list.hidden = !list.hidden;
    chip.setAttribute("aria-expanded", String(!list.hidden));
  });
  // A page the model ran `preview` on shows under the calls, live.
  const previews = el("div", "previews");
  const shownPages = new Set<string>();
  const update = (now: readonly Step[]) => {
    for (const s of now)
      for (const file of s.tool === "bash" && s.output ? previewsIn(s.output) : [])
        if (!shownPages.has(file)) (shownPages.add(file), previews.append(previewCard(file)));
    for (const s of now)
      for (const path of s.tool === "bash" && s.output ? downloadsIn(s.output) : [])
        if (!shownPages.has(`download ${path}`)) (shownPages.add(`download ${path}`), previews.append(downloadCard(path)));
    chip.innerHTML = `<svg viewBox="0 0 24 24">${TOOLS_ICON}</svg>`;
    chip.append(`${now.length} tool ${now.length === 1 ? "call" : "calls"}`);
    chip.hidden = !now.length;
    const open = new Set([...list.children].flatMap((c, i) => ((c as HTMLDetailsElement).open ? [i] : [])));
    list.replaceChildren(
      ...now.map((s, i) => {
        const item = document.createElement("details");
        const input = fullInput(s);
        const body = s.output === undefined && !input ? undefined : [input, s.output === undefined ? "" : s.output || "(no output)", s.truncated ? "(cut short here; the whole output is in your GitHub copy)" : ""].filter(Boolean).join("\n\n");
        item.className = `step${s.running ? " running" : ""}${body === undefined ? " bare" : ""}${s.isError ? " error" : ""}`;
        item.open = open.has(i) && body !== undefined;
        const summary = el("summary", "", s.label);
        item.append(summary);
        if (body === undefined) summary.addEventListener("click", (e) => e.preventDefault());
        else item.append(el("div", "step-out", body));
        return item;
      }),
    );
  };
  update(steps);
  return { parts: [chip, list, previews], update };
}

/** A download button for a file or folder the model offered: built from the files when clicked, so it's what's there now. */
function downloadCard(path: string) {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const b = btn("download-card", `Download ${name}`);
  b.title = path;
  b.addEventListener("click", async () => {
    b.disabled = true;
    try {
      const { name: file, blob } = await downloadBlob(path);
      const a = Object.assign(document.createElement("a"), { href: URL.createObjectURL(blob), download: file });
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
    } catch (e) {
      b.textContent = `Can't download ${name}: it's not in your files anymore`;
      console.warn("download", e);
    }
    b.disabled = false;
  });
  return b;
}

/** A live look at a page from the shell's files, in a sandboxed frame: links between its pages open here, others in a tab. */
function previewCard(file: string) {
  const root = file.slice(0, file.lastIndexOf("/"));
  let page = file;
  const card = el("div", "preview-card");
  const path = el("span", "preview-path");
  const reload = btn("", "Reload");
  const grow = btn("", "Full page");
  const head = el("div", "preview-head");
  head.append(path, reload, grow);
  const frame = document.createElement("iframe");
  frame.setAttribute("sandbox", "allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox");
  frame.title = "Preview of the site";
  const show = async () => {
    path.textContent = page.replace(/^\/repos\//, "");
    frame.srcdoc = await previewHtml(page, root).catch((e) => `<p style="font:14px system-ui;color:#888;padding:12px">Can't show ${page.replace(/[<&]/g, "")}: ${String((e as Error).message ?? e).replace(/[<&]/g, "")}</p>`);
  };
  reload.addEventListener("click", () => void show());
  // Full page: the card itself goes fixed over the app, so the frame isn't moved and nothing reloads.
  const full = (on: boolean) => {
    card.classList.toggle("full", on);
    grow.textContent = on ? "Close" : "Full page";
    document.body.style.overflow = on ? "hidden" : "";
  };
  grow.addEventListener("click", () => full(!card.classList.contains("full")));
  document.addEventListener("keydown", (e) => e.key === "Escape" && card.classList.contains("full") && full(false));
  const onMessage = (e: MessageEvent) => {
    if (!card.isConnected) return window.removeEventListener("message", onMessage);
    const to = e.source === frame.contentWindow ? previewTarget(page, (e.data as { beepPreview?: string })?.beepPreview, root) : undefined;
    if (to) ((page = to), void show());
  };
  window.addEventListener("message", onMessage);
  card.append(head, frame);
  void show();
  return card;
}

/** One thing the model said between tool calls, as its own bubble, with the chip for the calls after it. */
export function roundRow(r: { text?: string; steps: readonly Step[] }, animate = false) {
  const row = el("div", "row assistant");
  if (r.text) {
    const bubble = el("div", `bubble${animate ? "" : " still"}`);
    bubble.append(richText(r.text));
    row.append(bubble);
  }
  const calls = toolCalls(r.steps);
  row.append(...calls.parts);
  return { row, update: calls.update };
}

/**
 * A running turn's tool calls, under `anchor` (the typing bubble) like a finished reply's. Once the model says
 * something between calls, each thing it says shows above as its own bubble with the calls after it, as the finished
 * turn will show them.
 */
export function liveTurn(anchor: HTMLElement) {
  const lead = toolCalls([]);
  anchor.append(...lead.parts);
  const shown: { row: HTMLElement; update: (steps: readonly Step[]) => void }[] = [];
  const update = (steps: readonly Step[]) => {
    const groups = rounds(steps);
    groups.forEach((g, i) => {
      if (groups.length === 1 && !g.text) return lead.update(g.steps);
      if (!shown[i]) {
        // The calls made before it said anything move up into their own row, above its first bubble.
        if (!g.text) {
          const row = el("div", "row assistant");
          row.append(...lead.parts);
          shown[i] = { row, update: lead.update };
        } else shown[i] = roundRow(g, true);
        shown[i]!.row.classList.add("live");
        anchor.before(shown[i]!.row);
      }
      shown[i]!.update(g.steps);
    });
  };
  return { update, remove: () => shown.forEach((s) => s.row.remove()) };
}

/** A small chip under a bubble that opens a monospace box. */
function peek(icon: string, label: string, text: string) {
  const chip = btn("packet-chip");
  chip.setAttribute("aria-expanded", "false");
  chip.innerHTML = `<svg viewBox="0 0 24 24">${icon}</svg>`;
  chip.append(label);
  const box = el("div", "packet");
  box.append(...linkTurns(text));
  box.hidden = true;
  chip.addEventListener("click", () => {
    box.hidden = !box.hidden;
    chip.setAttribute("aria-expanded", String(!box.hidden));
  });
  return [chip, box];
}

/** A turn the packet names, by its whole ID or by the tag that ends it ("assistant [rje3]: …"), made a link to that message. */
const TURN_REF = /\b\d{8}-\d{9}-[a-z0-9]{4}\b|(?<=\[)[a-z0-9]{4}(?=\])/g;
/** Turn IDs by their last four characters, rebuilt when the chat changed. */
let tails = new Map<string, string[]>();
let tailsFor = "";
function byTail() {
  const key = `${chatLog.length}|${chatLog.at(-1)?.id}`;
  if (key !== tailsFor) {
    tailsFor = key;
    tails = new Map();
    for (const { id } of chatLog) tails.set(id.slice(-4), [...(tails.get(id.slice(-4)) ?? []), id]);
  }
  return tails;
}
function linkTurns(text: string): Node[] {
  const out: Node[] = [];
  let at = 0;
  for (const m of text.matchAll(TURN_REF)) {
    const full = m[0].length > 4 ? m[0] : (byTail().get(m[0]) ?? []);
    if (Array.isArray(full) && full.length !== 1) continue;
    out.push(document.createTextNode(text.slice(at, m.index)));
    const link = btn("turn-link", m[0]);
    link.title = "Show this message";
    link.addEventListener("click", () => jumpAny(Array.isArray(full) ? full[0]! : full));
    out.push(link);
    at = m.index + m[0].length;
  }
  out.push(document.createTextNode(text.slice(at)));
  return out;
}
/** How many of the newest turns are on screen: a chat of thousands would take the page seconds to draw. Grows by scrolling up. */
const PAGE = 200;
let shownTurns = PAGE;
/** Draws more, with what's on screen staying where it is. */
function showEarlier(turns = shownTurns + PAGE) {
  const fromEnd = log.scrollHeight - log.scrollTop;
  shownTurns = turns;
  renderLog();
  log.scrollTop = log.scrollHeight - fromEnd;
}
const earlier = btn("earlier", "Show earlier messages");
earlier.addEventListener("click", () => showEarlier());
new IntersectionObserver((seen) => seen.at(-1)!.isIntersecting && showEarlier(), { root: log, rootMargin: "600px 0px 0px" }).observe(earlier);
export function renderLog() {
  // What a reply on its way has on screen (the message, live calls, typing dots) isn't in the log yet, so it moves over.
  const live = [...log.children].filter((n) => n.matches(".pending, .typing-row, .live"));
  log.replaceChildren();
  lastDay = "";
  lastRow = null;
  if (!logReady && !chatLog.length) return; // Still opening: no "empty chat" flash.
  if (!chatLog.length) {
    const empty = el("div", "empty");
    empty.append(el("h1", "", "One chat, forever"), el("p", "", "Text like you would a friend. Every reply gets a fresh packet of what matters from everything you've said, and you can peek at it under each message."));
    const links = el("p", "links");
    const go = (href: string, text: string) => Object.assign(el("a", "", text), { href, target: "_blank", rel: "noopener" });
    links.append(go("blog/intro/", "How it works"), " · ", go("blog/research/", "The research"), " · ", go("https://github.com/KealJones/beep", "Code"));
    empty.append(links);
    log.append(empty);
  }
  refreshLoops();
  if (chatLog.length > shownTurns) log.append(earlier);
  for (const t of chatLog.slice(-shownTurns)) addTurn(t, false);
  // Jobs that ended during the reply still on its way: at the bottom until that reply is saved.
  for (const j of jobs.list.filter((j) => j.status !== "running" && !j.after)) log.append(jobCard(j));
  if (live.length) log.querySelector(".empty")?.remove(), log.append(...live);
  placeAsks();
  log.scrollTop = log.scrollHeight;
}

export function showTyping(on: boolean) {
  log.querySelector(".typing-row")?.remove();
  if (!on) return;
  const row = el("div", "row assistant typing-row");
  const bubble = el("div", "bubble last");
  bubble.setAttribute("role", "img");
  bubble.setAttribute("aria-label", "Beep is typing");
  bubble.append(el("span", "typing-dots"));
  bubble.firstElementChild!.append(el("i"), el("i"), el("i"));
  row.append(bubble);
  log.append(row);
  log.scrollTop = log.scrollHeight;
}

/** The record a wrapped thread leaves in the main chat; a tap opens the thread. */
export function recordCard(t: T.Thread, opens = true) {
  const card = btn("record");
  card.append(el("b", "", `Side thread wrapped up: ${t.title}`), t.wrap ?? "");
  if (opens) card.addEventListener("click", () => showThread(t));
  else card.disabled = true;
  return card;
}
