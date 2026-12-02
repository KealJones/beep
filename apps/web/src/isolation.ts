// Settings → Real Node: cross-origin isolation for the page, so StackBlitz's WebContainer (realnode.ts) can run.
// GitHub Pages can't send COOP/COEP headers, so a small service worker (public/coi-sw.js) adds them, registered only
// while the setting is on. Turning it on or off takes a reload: the page that loads next is isolated or isn't.
//
// While it's on, other sites' images and scripts load without cookies (COEP credentialless, Chromium and Firefox), or
// only if they allow being embedded (COEP require-corp, Safari). Everything Beep itself fetches uses CORS (the
// Anthropic API, GitHub and the relay, jsDelivr, Hugging Face), which isolation doesn't block.

import type { NodeBox } from "./realnode.ts";

/** "on" while Settings → Real Node is on. */
export const REAL_NODE_KEY = "beep:real-node";
/** The COEP value the worker was registered with, which WebContainer.boot has to match. */
export const COEP_KEY = "beep:real-node-coep";
/** Reloads tried this tab session to get isolated (sessionStorage), so a browser that won't isolate can't loop. */
const TRIES_KEY = "beep:real-node-tries";
export const SW_FILE = "coi-sw.js";

export type Coep = "credentialless" | "require-corp";

/** Programs that run in the container when real Node is on (realnode.ts). */
export const NODE_PROGRAMS = ["node", "npm", "npx", "pnpm", "yarn", "tsc", "vitest"] as const;
/** A command line that runs one of them. */
export const NODE_LINE = new RegExp(`(^|[\\s;&|(\`$])(${NODE_PROGRAMS.join("|")})(?=$|[\\s;&|)\`])`);
/** Installs and test runs take a while; a normal shell command gets a minute. */
export const RUN_TIMEOUT_MS = 10 * 60_000;

/** What the page knows at load. */
export interface Boot {
  on: boolean;
  isolated: boolean;
  /** Service workers work here (not in some private windows, or over plain http). */
  canSw: boolean;
  /** This page is already controlled by our worker. */
  controlled: boolean;
  /** Reloads already tried this session. */
  tries: number;
  /** The COEP to try. */
  coep: Coep;
}

export type Plan =
  | { do: "nothing" }
  | { do: "register"; coep: Coep }
  | { do: "unregister"; reload: boolean }
  | { do: "give-up"; problem: string };

/** What to do at page load. Pure, for tests. */
export function plan(b: Boot): Plan {
  if (!b.on) return { do: "unregister", reload: b.controlled };
  if (b.isolated) return { do: "nothing" };
  if (!b.canSw) return { do: "give-up", problem: "this browser doesn't allow service workers here (a private window can do that)" };
  if (b.tries >= 2) return { do: "give-up", problem: "the page still wasn't cross-origin isolated after reloading" };
  // Controlled but not isolated: the browser ignored credentialless (Safari). require-corp is the other way.
  if (b.controlled) return b.coep === "credentialless" ? { do: "register", coep: "require-corp" } : { do: "give-up", problem: "this browser didn't isolate the page" };
  return { do: "register", coep: b.coep };
}

/** Why real Node can't run on this page though it's on (set at load), or null. */
let problem: string | null = null;

const workerUrl = () => new URL(SW_FILE, location.href);
const ours = (scriptURL?: string) => Boolean(scriptURL && new URL(scriptURL).pathname === workerUrl().pathname);

/**
 * Runs once at page load: registers the worker and reloads when the setting is on and the page isn't isolated yet,
 * and unregisters it (reloading if it controlled this page) when the setting is off. Never throws.
 */
export async function startIsolation(store: Storage = localStorage, session: Storage = sessionStorage): Promise<void> {
  const sw = typeof navigator !== "undefined" && "serviceWorker" in navigator && isSecureContext ? navigator.serviceWorker : null;
  const b: Boot = {
    on: store.getItem(REAL_NODE_KEY) === "on",
    isolated: Boolean(globalThis.crossOriginIsolated),
    canSw: Boolean(sw),
    controlled: ours(sw?.controller?.scriptURL),
    tries: Number(session.getItem(TRIES_KEY) ?? 0),
    coep: store.getItem(COEP_KEY) === "require-corp" ? "require-corp" : "credentialless",
  };
  const step = plan(b);
  try {
    if (step.do === "nothing") session.removeItem(TRIES_KEY);
    if (step.do === "give-up") problem = step.problem;
    if (step.do === "unregister" && sw) {
      session.removeItem(TRIES_KEY);
      for (const r of await sw.getRegistrations()) if ([r.active, r.waiting, r.installing].some((w) => ours(w?.scriptURL))) await r.unregister();
      if (step.reload) location.reload();
    }
    if (step.do === "register" && sw) {
      store.setItem(COEP_KEY, step.coep);
      session.setItem(TRIES_KEY, String(b.tries + 1));
      const url = workerUrl();
      await sw.register(`${url.pathname}?coep=${step.coep}`);
      await Promise.race([sw.ready, new Promise((r) => setTimeout(r, 5000))]);
      location.reload();
    }
  } catch (e) {
    problem = `the isolation worker didn't start (${(e as Error)?.message ?? e})`;
  }
}

/** Turns the setting on or off; the page needs a reload to follow. */
export function setRealNode(on: boolean, store: Storage = localStorage, session: Storage = sessionStorage) {
  if (on) store.setItem(REAL_NODE_KEY, "on");
  else store.removeItem(REAL_NODE_KEY);
  session.removeItem(TRIES_KEY);
}

/** One line for Settings: whether real Node is running on this page, and why not. */
export function realNodeState(store: Pick<Storage, "getItem"> = localStorage): string {
  const on = store.getItem(REAL_NODE_KEY) === "on";
  const isolated = Boolean(globalThis.crossOriginIsolated);
  if (on && isolated) return "On for this page.";
  if (on) return problem ? `On, but it can't run here: ${problem}.` : "On after a reload.";
  return isolated ? "Off after a reload." : "";
}

/** Real Node for the shell, or why it's off: what the model is told. */
export type RealNode = { box: () => Promise<NodeBox> } | { off: string };

export const FALLBACK = "Without it, push a branch and read CI: git push, then gh run list --branch <branch> and gh run view <id>.";

/** The page's real Node, from the setting and the page's isolation; boots the container on first use. */
export function browserRealNode(store?: Pick<Storage, "getItem">, boot?: (coep: Coep) => Promise<NodeBox>): RealNode {
  let on = false;
  try {
    on = store?.getItem(REAL_NODE_KEY) === "on";
  } catch {
    // No storage: off.
  }
  if (!on) return { off: `real Node is off. Ask the user to turn on Settings → Real Node (WebContainer) and reload the page. ${FALLBACK}` };
  if (!globalThis.crossOriginIsolated)
    return { off: `real Node is on in Settings, but this page isn't cross-origin isolated${problem ? ` (${problem})` : ""}, so it can't start. Ask the user to reload the page. ${FALLBACK}` };
  const coep: Coep = store?.getItem(COEP_KEY) === "require-corp" ? "require-corp" : "credentialless";
  return { box: () => (boot ?? bootBox)(coep) };
}

let booted: Promise<NodeBox> | null = null;
/** Boots the page's one WebContainer, loading @webcontainer/api only now. A failed boot isn't kept. */
export function bootBox(coep: Coep): Promise<NodeBox> {
  return (booted ??= import("@webcontainer/api")
    .then(({ WebContainer }) => WebContainer.boot({ coep, workdirName: "beep" }))
    .then((wc) => wc as unknown as NodeBox)
    .catch((e) => {
      booted = null;
      throw e;
    }));
}
