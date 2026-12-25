import assert from "node:assert/strict";
import { test } from "node:test";
import { AUTH_KEY } from "../src/github.ts";
import { Settings, STORE_KEY } from "../src/settings.ts";
import { openVault, secretKey } from "../src/vault.ts";

function memStore(first: Record<string, string> = {}) {
  const m = new Map(Object.entries(first));
  return { all: m, getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k) };
}
const newKey = () => crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]) as Promise<CryptoKey>;
const NAMES = [AUTH_KEY, secretKey("anthropic-key")];
/** Once everything set is sealed, and what waited for that has run. */
const settled = async (vault: { sealed(): Promise<boolean> }) => (await vault.sealed(), new Promise((r) => setTimeout(r)));

test("a key and sign-in saved in the clear are sealed, still read back, and survive a reload", async () => {
  const key = await newKey();
  const store = memStore({ [STORE_KEY]: JSON.stringify({ values: { "anthropic-key": "sk-ant-secret", memory: false }, changed: {}, device: {} }), [AUTH_KEY]: '{"access_token":"ghu_secret"}' });
  const open = async () => {
    const vault = (await openVault(store, NAMES, true, undefined, async () => key))!;
    return { vault, config: new Settings(store, undefined, vault) };
  };
  const first = await open();
  assert.equal(first.config.get("anthropic-key"), "sk-ant-secret");
  await settled(first.vault);
  assert.doesNotMatch(JSON.stringify([...store.all]), /secret"|sk-ant|ghu_/);
  const again = await open();
  assert.deepEqual([again.config.get("anthropic-key"), again.config.get("memory"), again.vault.getItem(AUTH_KEY)], ["sk-ant-secret", false, '{"access_token":"ghu_secret"}']);
  again.config.set("anthropic-key", "sk-new");
  again.vault.setItem(AUTH_KEY, "refreshed");
  await settled(again.vault);
  await first.vault.reload(AUTH_KEY);
  assert.equal(first.vault.getItem(AUTH_KEY), "refreshed", "another tab's refreshed sign-in is the one used");
  assert.equal((await open()).config.get("anthropic-key"), "sk-new");
  again.config.reset("anthropic-key");
  assert.equal((await open()).config.get("anthropic-key"), "");
});

test("a preview never seals, and a browser that lost its key asks for the secrets again instead of failing", async () => {
  const store = memStore({ [AUTH_KEY]: "plain" });
  assert.equal(await openVault(store, NAMES, false, undefined, newKey), undefined);
  assert.equal(store.getItem(AUTH_KEY), "plain");
  const vault = (await openVault(store, NAMES, true, undefined, newKey))!;
  vault.setItem(secretKey("anthropic-key"), "sk");
  await settled(vault);
  const lost = (await openVault(store, NAMES, true, undefined, newKey))!;
  assert.equal(lost.getItem(secretKey("anthropic-key")), null);
  assert.equal(await openVault(store, NAMES, true, undefined, () => Promise.reject(new Error("no IndexedDB"))), undefined);
});

test("a key pasted while the vault was closed wins over the older sealed one, and a vault that opens too late touches nothing", async () => {
  const key = await newKey();
  const store = memStore();
  const open = async (late?: AbortSignal) => openVault(store, NAMES, true, late, async () => key);
  const before = (await open())!;
  new Settings(store, undefined, before).set("anthropic-key", "sk-old");
  await settled(before);
  new Settings(store).set("anthropic-key", "sk-new");
  const after = (await open())!;
  assert.equal(new Settings(store, undefined, after).get("anthropic-key"), "sk-new");
  await settled(after);
  assert.doesNotMatch(store.getItem(STORE_KEY)!, /sk-new/);
  store.setItem(AUTH_KEY, "plain");
  assert.equal(await open(AbortSignal.abort()), undefined);
  assert.equal(store.getItem(AUTH_KEY), "plain");
});

test("a key that can't be sealed stays in the settings record", async () => {
  const store = memStore({ [STORE_KEY]: JSON.stringify({ values: { "anthropic-key": "sk" }, changed: {}, device: {} }) });
  const set = store.setItem;
  store.setItem = (k, v) => { if (v.startsWith("sealed1:")) throw new Error("full"); set(k, v); };
  const sealer = (await openVault(store, NAMES, true, undefined, newKey))!;
  new Settings(store, undefined, sealer);
  await settled(sealer);
  assert.match(store.getItem(STORE_KEY)!, /"sk"/);
});

test("once it's in use, the vault keeps saving after the page's give-up timer fires", async () => {
  const key = await newKey();
  const store = memStore();
  const late = new AbortController();
  const vault = (await openVault(store, NAMES, true, late.signal, async () => key))!;
  late.abort();
  vault.setItem(AUTH_KEY, "changed later");
  assert.equal(await vault.sealed(), true);
  assert.equal((await openVault(store, NAMES, true, undefined, async () => key))!.getItem(AUTH_KEY), "changed later");
});
