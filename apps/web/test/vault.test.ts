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
const settled = () => new Promise((r) => setTimeout(r, 20));

test("a key and sign-in saved in the clear are sealed, still read back, and survive a reload", async () => {
  const key = await newKey();
  const store = memStore({ [STORE_KEY]: JSON.stringify({ values: { "anthropic-key": "sk-ant-secret", memory: false }, changed: {}, device: {} }), [AUTH_KEY]: '{"access_token":"ghu_secret"}' });
  const open = async () => {
    const vault = (await openVault(store, NAMES, true, async () => key))!;
    return { vault, config: new Settings(store, undefined, vault) };
  };
  const first = await open();
  assert.equal(first.config.get("anthropic-key"), "sk-ant-secret");
  await settled();
  assert.doesNotMatch(JSON.stringify([...store.all]), /secret"|sk-ant|ghu_/);
  const again = await open();
  assert.deepEqual([again.config.get("anthropic-key"), again.config.get("memory"), again.vault.getItem(AUTH_KEY)], ["sk-ant-secret", false, '{"access_token":"ghu_secret"}']);
  again.config.set("anthropic-key", "sk-new");
  again.vault.setItem(AUTH_KEY, "refreshed");
  await settled();
  await first.vault.reload(AUTH_KEY);
  assert.equal(first.vault.getItem(AUTH_KEY), "refreshed", "another tab's refreshed sign-in is the one used");
  assert.equal((await open()).config.get("anthropic-key"), "sk-new");
  again.config.reset("anthropic-key");
  assert.equal((await open()).config.get("anthropic-key"), "");
});

test("a preview never seals, and a browser that lost its key asks for the secrets again instead of failing", async () => {
  const store = memStore({ [AUTH_KEY]: "plain" });
  assert.equal(await openVault(store, NAMES, false, newKey), undefined);
  assert.equal(store.getItem(AUTH_KEY), "plain");
  const vault = (await openVault(store, NAMES, true, newKey))!;
  vault.setItem(secretKey("anthropic-key"), "sk");
  await settled();
  const lost = (await openVault(store, NAMES, true, newKey))!;
  assert.equal(lost.getItem(secretKey("anthropic-key")), null);
  assert.equal(await openVault(store, NAMES, true, () => Promise.reject(new Error("no IndexedDB"))), undefined);
});
