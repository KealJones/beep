// Keeps the API key and the GitHub sign-in encrypted in localStorage (AES-GCM). The key that opens them is made in this
// browser, sits in IndexedDB and can't be exported, so a copy of localStorage, or of what's on the disk's pages, doesn't
// give them away. It can't stop code running in this page, which can use the key the way the app does.

type Store = Pick<Storage, "getItem" | "setItem" | "removeItem">;

/** Where a secret setting is kept (settings.ts). */
export const secretKey = (name: string) => `beep:secret:${name}`;
const SEALED = "sealed1:";

const base64 = (b: Uint8Array) => btoa(String.fromCharCode(...b));
const bytes = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

/** The browser's one encryption key, made the first time. Two tabs making it at once end up with the same one. */
async function browserKey(): Promise<CryptoKey> {
  const made = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  return new Promise((ok, fail) => {
    const req = indexedDB.open("beep-vault", 1);
    req.onupgradeneeded = () => req.result.createObjectStore("keys");
    req.onerror = () => fail(req.error);
    req.onsuccess = () => {
      const db = req.result;
      const tx = db.transaction("keys", "readwrite");
      const get = tx.objectStore("keys").get("key");
      let key = made;
      get.onsuccess = () => (get.result ? (key = get.result) : tx.objectStore("keys").put(made, "key"));
      tx.oncomplete = () => (db.close(), ok(key));
      tx.onabort = () => (db.close(), fail(tx.error));
    };
  });
}

export interface Vault extends Store {
  /** Reads one again after another tab changed it (a storage event): a refreshed sign-in there has to be the one used here. */
  reload(key: string | null): Promise<void>;
  /** Once everything set so far is sealed and saved: whether it all was. */
  sealed(): Promise<boolean>;
}

/**
 * localStorage with the secrets sealed: read once here, then kept in memory, so callers stay synchronous. Secrets still
 * in the clear are sealed on the way in. `secrets` are the storage keys to seal. Undefined when this browser can't (no
 * IndexedDB, say); secrets then stay as older versions kept them. `make` false only opens what's already sealed.
 * Once `late` is aborted the page has gone on without it, so it changes nothing.
 */
export async function openVault(store: Store, secrets: readonly string[], make = true, late?: AbortSignal, getKey: () => Promise<CryptoKey> = browserKey): Promise<Vault | undefined> {
  const names = new Set(secrets);
  const isSealed = (v: string | null): v is string => !!v?.startsWith(SEALED);
  if (!make && ![...names].some((k) => isSealed(store.getItem(k)))) return undefined;
  try {
    const key = await getKey();
    const open = new Map<string, string>();
    let ready = false;
    let writes: Promise<unknown> = Promise.resolve();
    let failed = false;
    /** One after another, so the last value set is the one kept. */
    const seal = (name: string) =>
      (writes = writes.then(async () => {
        const value = open.get(name);
        if (value === undefined) return;
        const iv = crypto.getRandomValues(new Uint8Array(12));
        const data = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(value)));
        if (open.get(name) === value && (ready || !late?.aborted)) store.setItem(name, `${SEALED}${base64(iv)}.${base64(data)}`);
      }).catch(() => void (failed = true)));
    const read = async (name: string) => {
      const raw = store.getItem(name);
      if (raw === null) return void open.delete(name);
      if (!isSealed(raw)) return open.set(name, raw), void (await seal(name));
      const [iv, data] = raw.slice(SEALED.length).split(".").map(bytes);
      // Sealed by a key this browser no longer has: the same as not being there.
      const text = await crypto.subtle.decrypt({ name: "AES-GCM", iv: iv! }, key, data!).catch(() => undefined);
      text ? open.set(name, new TextDecoder().decode(text)) : open.delete(name);
    };
    await Promise.all([...names].map(read));
    if (late?.aborted) return undefined;
    ready = true; // from here the page uses it, however long after `late` was meant to fire
    return {
      getItem: (k) => (names.has(k) ? (open.get(k) ?? null) : store.getItem(k)),
      setItem: (k, v) => (names.has(k) ? (open.set(k, v), void seal(k)) : store.setItem(k, v)),
      removeItem: (k) => (open.delete(k), store.removeItem(k)),
      // After this tab's own writes, so it never reads back something older than it just set.
      reload: async (k) => void (k && names.has(k) && (await writes, await read(k))),
      sealed: () => writes.then(() => !failed),
    };
  } catch {
    return undefined;
  }
}
