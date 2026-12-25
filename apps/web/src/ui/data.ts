// Settings → Your data: export, import, delete everything, and the developer's Copy for Claude.

import { dayOf, sessionsOf, importHooks, type LogTurn } from "@beep/core";
import type { Step } from "../chat.ts";
import * as GH from "../github.ts";
import * as Store from "../store.ts";
import * as Outbox from "../outbox.ts";
import { clearFiles, FILES_KEY, homeFiles, replaceHome } from "../tools.ts";
import { cleanTopics } from "../topics.ts";
import { busy, chatLog, chatParts, dropUnsent, forget, ghEnv, jobsLoaded, offersLoaded, packets, packetsLoaded, replaceChat, setLogReady, threads } from "../state.ts";
import { saveToGitHub } from "../sync.ts";
import { $, el, setStatus, settings } from "./dom.ts";
import { connection, preset } from "./settings.ts";

// Copy for Claude: the recent chat as text, packets and calls included, to paste into a chat about Beep. Only shows
// after opening the app once with #debug in the URL (shortcut: a hidden switch for the developer, not a feature yet).
// Safari adds a typed #debug to an open page without reloading it, so the hash is watched too.
const debugSwitch = () => {
  if (location.hash === "#debug") localStorage.setItem("beep:debug", "1");
  $("copy-chat").hidden = localStorage.getItem("beep:debug") !== "1";
};
debugSwitch();
addEventListener("hashchange", debugSwitch);
const clip = (s = "", n = 800) => (s.length > n ? `${s.slice(0, n)}… (${s.length - n} more chars)` : s);
function chatForClaude(turns: readonly LogTurn[]): string {
  const c = connection();
  const out = [`# Beep chat, ${turns.length} messages, copied ${new Date().toISOString()}`, `provider ${preset().id} · model ${c.model} · profile ${c.profile.name} · ${location.href.split("#")[0]}`];
  const calls = (steps?: readonly Step[]) => (steps ?? []).filter((s) => s.tool).map((s) => `- ${s.label}${s.isError ? " (error)" : ""}\n  ${clip(s.output).replace(/\n/g, "\n  ")}`);
  for (const t of turns) {
    out.push("", `## ${t.role} · ${t.at} · ${t.id}`, t.content);
    const p = packets[t.role === "user" ? t.id : ""];
    if (p) {
      out.push("", `### packet (${p.tokens} tokens, ${p.raw} raw turns, ${p.model})`, p.text || "(empty)");
      if (p.prefetch?.length) out.push("", "### prefetched", ...calls(p.prefetch));
    }
    const steps = t.role === "assistant" ? packets[t.re ?? ""]?.steps : undefined;
    if (steps?.some((s) => s.tool)) out.push("", "### calls", ...calls(steps));
  }
  return out.join("\n");
}
$("copy-chat").addEventListener("click", () => {
  // No prompt first: Safari only lets a tap write the clipboard straight away.
  settings.close(); // the line that says it worked is behind it
  const turns = chatLog.slice(-40);
  void navigator.clipboard.writeText(chatForClaude(turns)).then(
    () => setStatus(`Copied the last ${turns.length} messages. Paste them to Claude.`, true),
    () => setStatus("Couldn't copy: this browser blocked the clipboard."),
  );
});

$("export").addEventListener("click", async () => {
  const files = await homeFiles().catch(() => ({}));
  const parts = Object.fromEntries(Object.entries(chatParts).map(([name, part]) => [name, part.get()]));
  const blob = new Blob([JSON.stringify({ log: chatLog, files, ...parts }, null, 2)], { type: "application/json" });
  const a = el("a") as HTMLAnchorElement;
  a.href = URL.createObjectURL(blob);
  a.download = `beep-${new Date().toISOString().slice(0, 10)}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 60_000); // a big file may still be on its way to disk
});

$<HTMLInputElement>("import").addEventListener("change", async (e) => {
  const file = (e.target as HTMLInputElement).files?.[0];
  (e.target as HTMLInputElement).value = "";
  if (!file) return;
  await Promise.all([packetsLoaded, jobsLoaded, offersLoaded]);
  if (busy()) return;
  try {
    const data = JSON.parse(await file.text());
    // Only the shapes the chat reads get in (a log, or an export from before it); anything else is refused.
    if (data && typeof data === "object" && Array.isArray(data.history)) cleanTopics(data.history);
    const imported = Store.asLog(data ?? {});
    if (!imported) throw new Error("That file isn't a Beep export (or it has a day without a date).");
    cleanTopics([{ id: "", turns: imported }]); // a log's topics too, so bad data can't reach topicTree
    // Its hooks come in turned off, and the prompt says how many, so none starts running unnoticed.
    const incoming = importHooks(data.hooks, sessionsOf(imported));
    const note = incoming.length ? ` It brings ${incoming.length} ${incoming.length === 1 ? "hook" : "hooks"} from your rules, turned off: turn each on under its message.` : "";
    const any = chatLog.length || threads.length;
    if ((any || incoming.length) && !confirm(`${any ? "Replace the chat in this browser, with its side threads and what Beep remembers, with the imported one?" : "Import this chat?"}${note}`)) return;
    if (busy()) return;
    const files = data.files && typeof data.files === "object" ? Object.entries(data.files).filter(([p, c]) => p.startsWith("/home/") && typeof c === "string") : [];
    // Turns in the file that were deleted here before are wanted again.
    GH.unskipTurns(ghEnv, imported.flatMap((t) => (t.legacy ? [t.id, dayOf(t)] : [t.id])));
    await replaceChat(imported, data);
    await replaceHome(Object.fromEntries(files) as Record<string, string>);
    setLogReady(true); // An import replaces a saved chat that couldn't be read, too.
    $("unsaved").hidden = true;
    saveToGitHub();
  } catch (err) {
    alert(err instanceof Error ? err.message : String(err));
  }
});

$("clear").addEventListener("click", async () => {
  if (busy() || !confirm("Delete the whole chat from this browser: messages, side threads, what Beep remembers, and its files (with the shell's git clones)? This can't be undone. Export first if you want a copy; attached photos and PDFs aren't in it.")) return;
  await Promise.all([packetsLoaded, jobsLoaded, offersLoaded]);
  if (busy()) return;
  forget([...chatLog]);
  localStorage.removeItem(FILES_KEY);
  for (const w of Outbox.waiting(localStorage)) dropUnsent(w.id);
  await clearFiles().catch((e) => alert(`The shell's files couldn't be deleted: ${e?.message ?? e}`));
  await replaceChat([], {}).catch((e) => alert(`The chat couldn't be deleted: ${e?.message ?? e}`));
});
