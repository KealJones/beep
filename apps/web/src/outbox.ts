// Messages sent but not answered yet, kept so a reload or a closed tab doesn't lose them: they go back in the box,
// never out again on their own. Each belongs to the tab that sent it, so another open tab leaves it alone.
// No DOM, so it tests in Node.

type Store = Pick<Storage, "getItem" | "setItem">;

export interface Waiting {
  id: string;
  text: string;
  /** The tab waiting for the reply, or with the message back in its box; empty when a failed side thread let it go. */
  tab: string;
  /** For a side thread's message: the main-chat turn the thread hangs off. */
  parent?: string;
}

export const OUTBOX_KEY = "beep:outbox";
/** Where a waiting message's files are kept in IndexedDB. */
export const filesKey = (id: string) => `outbox:${id}`;

export const waiting = (store: Store): Waiting[] => {
  try {
    const list = JSON.parse(store.getItem(OUTBOX_KEY) ?? "[]");
    return Array.isArray(list) ? list.filter((w) => typeof w?.id === "string" && typeof w.text === "string" && typeof w.tab === "string") : [];
  } catch {
    return [];
  }
};
const save = (store: Store, list: Waiting[]) => {
  try {
    store.setItem(OUTBOX_KEY, JSON.stringify(list));
  } catch {
    // Full storage must not stop the send itself.
  }
};

export const add = (store: Store, w: Waiting) => save(store, [...waiting(store), w]);
export const drop = (store: Store, id: string) => save(store, waiting(store).filter((w) => w.id !== id));
/** Lets go of it, so the next claim gets it: a side thread's send failed with another thread on screen. */
export const release = (store: Store, id: string) => save(store, waiting(store).map((w) => (w.id === id ? { ...w, tab: "" } : w)));

/** Hands `tab` the messages no open tab holds, oldest first: the main chat's, or the side thread's off `parent`. It holds them until they're sent again. */
export function claim(store: Store, openTabs: ReadonlySet<string>, tab: string, parent?: string): Waiting[] {
  const list = waiting(store);
  const back = list.filter((w) => !openTabs.has(w.tab) && w.parent === parent);
  if (back.length) save(store, list.map((w) => (back.includes(w) ? { ...w, tab } : w)));
  return back;
}

/** Whether a side thread's message is waiting. shortcut: counts one another open tab is still sending, which only shows a hint early. */
export const threadsWaiting = (store: Store) => waiting(store).some((w) => w.parent);
/** The tabs with a message waiting. */
export const tabs = (store: Store) => [...new Set(waiting(store).map((w) => w.tab))].filter(Boolean);
