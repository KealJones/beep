// Attachments in the browser: shrink images before they're sent, and keep files in IndexedDB (too big for localStorage).

import type { Attachment, Step } from "./chat.ts";
import { mergeSavedLog, mergeSavedPackets } from "./store.ts";
import type { LogTurn } from "@beep/core";

/** The longest side the model gets; bigger images cost more and aren't seen better. */
const MAX_SIDE = 1568;
const MAX_PDF = 20 * 1024 * 1024;

export const toBase64 = (buf: ArrayBuffer | Uint8Array) => {
  let s = "";
  const bytes = new Uint8Array(buf);
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
};

/** A picked or pasted file, ready to send: images scaled down to JPEG, PDFs as they are. */
export async function prepare(file: File): Promise<Attachment> {
  if (file.type === "application/pdf") {
    if (file.size > MAX_PDF) throw new Error(`${file.name} is over 20 MB.`);
    return { name: file.name, type: file.type, data: toBase64(await file.arrayBuffer()) };
  }
  if (!file.type.startsWith("image/")) throw new Error(`${file.name} isn't an image or a PDF.`);
  const bitmap = await createImageBitmap(file);
  const scale = Math.min(1, MAX_SIDE / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(bitmap.width * scale);
  canvas.height = Math.round(bitmap.height * scale);
  const ctx = canvas.getContext("2d")!;
  ctx.fillStyle = "#fff"; // JPEG has no transparency; white beats black behind a screenshot.
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  const blob = await new Promise<Blob>((ok, fail) => canvas.toBlob((b) => (b ? ok(b) : fail(new Error("Couldn't read that image."))), "image/jpeg", 0.85));
  const name = (file.name && file.name !== "image.png" ? file.name : `pasted-${Date.now()}.png`).replace(/\.\w+$/, "") + ".jpg";
  return { name, type: "image/jpeg", data: toBase64(await blob.arrayBuffer()) };
}

export const dataUrl = (a: Attachment) => `data:${a.type};base64,${a.data}`;

// ── IndexedDB: one store, keyed by turn ID (or the old "<day>#<turn>" and "<thread id>#<turn>" keys) ──

let db: Promise<IDBDatabase> | null = null;
const open = () =>
  (db ??= new Promise((ok, fail) => {
    const req = indexedDB.open("long-con", 1); // database name kept so attachments saved before the rename stay
    req.onupgradeneeded = () => req.result.createObjectStore("attachments");
    req.onsuccess = () => ok(req.result);
    req.onerror = () => fail(req.error);
  }).then(
    // A closed or failed connection isn't kept, so the next call opens a new one.
    (d) => ((d as IDBDatabase).onclose = () => (db = null), d as IDBDatabase),
    (e) => ((db = null), Promise.reject(e)),
  ));

/** Several requests in one transaction. Resolves once it commits: a request can succeed and its write still be thrown away (a full disk). */
const all = async (mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest[]): Promise<unknown[]> => {
  const tx = (await open()).transaction("attachments", mode);
  return new Promise((ok, fail) => {
    const reqs = fn(tx.objectStore("attachments"));
    tx.oncomplete = () => ok(reqs.map((r) => r.result));
    tx.onabort = () => fail(tx.error);
  });
};
const run = async <T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> => (await all(mode, (s) => [fn(s)]))[0] as T;

/** Which chat this page opened: a new mark each time an import or Delete everything replaces it. */
const MARK = "chat:mark";
let opened: unknown;

/**
 * Changes one value of the chat in a single transaction, so another tab's save can't land between the read and the write.
 * Refuses once another tab has replaced the chat this page opened, however late that save was queued. Returns the new value.
 */
const change = async <T>(key: string, fn: (saved: unknown) => T): Promise<T> => {
  const tx = (await open()).transaction("attachments", "readwrite");
  const store = tx.objectStore("attachments");
  return new Promise((ok, fail) => {
    let next: T;
    let why: unknown;
    const mark = store.get(MARK);
    const req = store.get(key);
    req.onsuccess = () => {
      try {
        if (mark.result !== opened) throw new Error("the chat was replaced in another tab");
        store.put((next = fn(req.result)), key);
      } catch (e) {
        why = e;
        tx.abort();
      }
    };
    tx.oncomplete = () => ok(next);
    tx.onabort = () => fail(why ?? tx.error);
  });
};

export const saveFiles = (key: string, files: Attachment[]) => run("readwrite", (s) => s.put(files, key));
export const loadFiles = (key: string) => run<Attachment[] | undefined>("readonly", (s) => s.get(key));
export const clearFiles = () => run("readwrite", (s) => s.clear());
/** Turns' attachments and whole tool records. */
export const forgetTurns = (ids: readonly string[]) => all("readwrite", (s) => ids.flatMap((id) => [id, `steps:${id}`, `steps:${id}:prefetch`].map((k) => s.delete(k))));

// Every turn's packet and tool record, one value: too big for localStorage's ~5 MB once a chat runs long.
/** Saves these packets with any another tab saved since; `gone` are the deleted turns' IDs. Returns them all. */
export const savePackets = <T extends object>(packets: T, gone: ReadonlySet<string>) => change("packets:all", (saved) => mergeSavedPackets(packets, saved, gone));
export const loadPackets = <T>() => run<T | undefined>("readonly", (s) => s.get("packets:all"));

// The turn log, one value (store.ts opens it and moves older copies in). A save keeps turns another tab saved since.
export const logDb = {
  load: async () => {
    const [log, mark] = await all("readonly", (s) => [s.get("log:all"), s.get(MARK)]);
    opened = mark;
    return log as unknown;
  },
  save: (log: LogTurn[], gone: ReadonlySet<string> = new Set()) => change("log:all", (saved) => mergeSavedLog(log, saved, gone)),
};
/** The log and packets as given, whatever was saved before: an import, or deleting everything. */
export const replaceChat = async (log: LogTurn[], packets: object) => {
  const mark = crypto.randomUUID();
  await all("readwrite", (s) => [s.put(log, "log:all"), s.put(packets, "packets:all"), s.put(mark, MARK)]);
  opened = mark;
};

// The offers ledger (core's loops.ts), one value next to the log; store.ts opens it.
export const offersDb = { load: () => run<unknown>("readonly", (s) => s.get("offers:all")), save: (ledger: object) => run("readwrite", (s) => s.put(ledger, "offers:all")) };

// Background jobs' records, the whole list as one value, for the same reason.
export const saveJobs = (jobs: object) => run("readwrite", (s) => s.put(jobs, "jobs:all"));
export const loadJobs = <T>() => run<T | undefined>("readonly", (s) => s.get("jobs:all"));

// Whole tool records ("steps:<key>"): localStorage keeps trimmed copies, GitHub gets these.
export const saveSteps = (key: string, steps: Step[]) => run("readwrite", (s) => s.put(steps, `steps:${key}`));
export const loadSteps = (key: string) => run<Step[] | undefined>("readonly", (s) => s.get(`steps:${key}`));
