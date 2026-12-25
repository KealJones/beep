// Attached files: each composer's "+" button, paste and tray, and the thumbnails under a message.

import type { LogTurn } from "@beep/core";
import type { Attachment } from "../chat.ts";
import * as Files from "../files.ts";
import * as GH from "../github.ts";
import { loadFirst, unsavedFiles } from "../state.ts";
import { btn, el, errText, setStatus } from "./dom.ts";

/** Thumbnails for images, a name tile for PDFs. */
export function fileStrip(files: Attachment[]) {
  const strip = el("div", "files");
  for (const f of files) strip.append(fileTile(f));
  return strip;
}
function fileTile(f: Attachment) {
  if (f.type === "application/pdf") return el("div", "doc", `PDF\n${f.name}`);
  const img = el("img", "thumb") as HTMLImageElement;
  img.src = Files.dataUrl(f);
  img.alt = f.name;
  return img;
}

/** Keeps a message's files in this browser, and queues them for the GitHub repo. */
export async function keepFiles(turn: LogTurn, files: Attachment[]) {
  await Files.saveFiles(turn.id, files).catch(() => setStatus("Couldn't keep the files in this browser; they were still sent."));
  for (const f of files) unsavedFiles[GH.attachmentPath(turn, f.name)] = f.data;
}

/** A composer's "+" button, paste and tray. */
export function attacher(text: HTMLTextAreaElement, picker: HTMLInputElement, tray: HTMLElement, onChange: () => void, report: (msg: string) => void) {
  const files: Attachment[] = [];
  const render = () => {
    tray.hidden = !files.length;
    tray.replaceChildren(...files.map((f, i) => {
      const box = el("div", "file");
      const x = btn("", "✕");
      x.setAttribute("aria-label", `Remove ${f.name}`);
      x.addEventListener("click", () => (files.splice(i, 1), render()));
      box.append(fileTile(f), x);
      return box;
    }));
    onChange();
  };
  let adding: Promise<unknown> = Promise.resolve();
  const add = (list: Iterable<File>) => (adding = adding.then(async () => {
    for (const file of list) {
      try {
        files.push(await Files.prepare(file));
      } catch (err) {
        report(errText(err));
      }
    }
    render();
  }));
  picker.addEventListener("change", () => {
    void add([...(picker.files ?? [])]);
    picker.value = "";
  });
  text.addEventListener("paste", (e) => {
    const pasted = [...(e.clipboardData?.files ?? [])];
    if (!pasted.length) return;
    e.preventDefault();
    void add(pasted);
  });
  return {
    files,
    /** Once every picked or pasted file is in, so a quick Enter doesn't send without them. */
    ready: () => adding,
    clear: () => (files.splice(0), render()),
    restore: (back: Attachment[]) => (files.splice(0, files.length, ...back), render()),
  };
}

/** Fills in a saved message's files once they're read back from IndexedDB, from the first of `keys` that has them. */
export function showSavedFiles(row: HTMLElement, keys: string[]) {
  loadFirst(Files.loadFiles, keys).then((files) => files?.length && row.querySelector(".line, .bubble")!.after(fileStrip(files)), () => {});
}
