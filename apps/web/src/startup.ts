// What runs before the rest of the page: crash reports on, leftovers of older versions cleared. main.ts imports it first.

import { warmShell } from "./tools.ts";
import * as Telemetry from "./telemetry.ts";

// Anonymous crash and usage reports (Settings → Privacy): uncaught errors, and a tab that died mid-work last time.
Telemetry.install();

// Real Node (StackBlitz's WebContainer) is gone: unregister its isolation worker for anyone who had it on, reloading
// if it still controlled this page, so the page stops being cross-origin isolated.
void navigator.serviceWorker?.getRegistrations().then(async (regs) => {
  const old = regs.filter((r) => [r.active, r.waiting, r.installing].some((w) => w?.scriptURL.includes("/coi-sw.js")));
  for (const r of old) await r.unregister();
  for (const k of ["beep:real-node", "beep:real-node-coep"]) localStorage.removeItem(k);
  if (old.length && navigator.serviceWorker.controller?.scriptURL.includes("/coi-sw.js")) location.reload();
}).catch(() => {});
// The shell's code loads now, while this deploy's files are still there, not on the first bash call hours later.
setTimeout(warmShell, 1500);

// Moves anything saved under the old key prefix to "beep:", once (same origin, so it carries over).
for (const old of Object.keys(localStorage).filter((k) => k.startsWith("long-con:"))) {
  const key = `beep:${old.slice(9)}`;
  const value = localStorage.getItem(old)!;
  localStorage.removeItem(old); // first, so a big history doesn't need room for two copies
  try {
    if (localStorage.getItem(key) === null) localStorage.setItem(key, value);
  } catch {
    localStorage.setItem(old, value);
  }
}
