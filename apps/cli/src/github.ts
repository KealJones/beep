// GitHub sync for the terminal chat: the web chat's own pull and sync (apps/web/src/github.ts), with the folder's
// store.json standing in for the browser's localStorage. Signed in to the same beep-chats repo, the terminal and the
// web app are one chat: each pulls the other's turns before it saves its own.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import type { LogTurn } from "@beep/core";
import type { Step } from "@beep/web/chat";
import * as GH from "@beep/web/github";
import { fileStore, lock } from "./chat.ts";

export const GITHUB_USAGE = `Usage: beep github [owner/name] [options]

Saves the terminal chat to the private GitHub repo the web app syncs to, so the terminal and the web app are one
chat. Signs in with a code you enter on github.com, then finds your Beep repo (or uses owner/name). After that,
every chat pulls the repo's new turns when it starts and before each message, and pushes its own after each answer.

Options:
  --dir <folder>   The chat's folder (default ~/.beep)
  --off            Stop syncing and sign out (nothing in the repo or the folder is deleted)`;

/** The whole tool records of messages the repo doesn't have yet, from the folder's own turns/ files. */
export function localFull(dir: string, env: GH.Env, log: readonly LogTurn[]): Record<string, Step[]> {
  const full: Record<string, Step[]> = {};
  for (const t of GH.unsyncedTurns(env, log)) {
    let saved: { steps?: Step[]; prefetch?: Step[] } | null = null;
    try {
      saved = JSON.parse(fs.readFileSync(path.join(dir, GH.turnPath(t)), "utf8"));
    } catch {
      continue; // No local record: the trimmed copy in packets.json goes up instead.
    }
    if (saved?.steps?.length) full[t.id] = saved.steps;
    if (saved?.prefetch?.length) full[`${t.id}:prefetch`] = saved.prefetch;
  }
  return full;
}

/**
 * Pulls the repo's new turns into `log` and `packets`, has `save` write them to the folder (with their whole tool
 * records), then pushes what the repo doesn't have. Does nothing without a repo set up.
 */
export async function syncFolder(dir: string, env: GH.Env, log: LogTurn[], packets: GH.Packets, save: (full: Record<string, Step[]>) => void): Promise<{ pulled: number; sent: number }> {
  if (!GH.savedRepo(env)) return { pulled: 0, sent: 0 };
  const got: Record<string, Step[]> = {};
  const pulled = await GH.pull(env, log, packets, () => true, (k, s) => (got[k] = s));
  if (pulled) save(got);
  const sent = await GH.sync(env, log, packets, new Date(), {}, localFull(dir, env, log));
  return { pulled, sent };
}

export async function github(argv: string[], io: { fetch?: typeof fetch; out?: (line: string) => void; sleep?: (ms: number) => Promise<unknown> } = {}): Promise<number> {
  const say = io.out ?? ((line: string) => console.log(line));
  let args;
  try {
    args = parseArgs({ args: argv, options: { dir: { type: "string" }, off: { type: "boolean" }, help: { type: "boolean", short: "h" } }, allowPositionals: true });
  } catch (e) {
    say(`${(e as Error).message}\n\n${GITHUB_USAGE}`);
    return 1;
  }
  if (args.values.help) return say(GITHUB_USAGE), 0;
  const dir = path.resolve(args.values.dir ?? path.join(os.homedir(), ".beep"));
  fs.mkdirSync(dir, { recursive: true });
  // A running chat keeps store.json in memory and would write over the sign-in, so this waits for it to close.
  const unlock = lock(dir);
  if (typeof unlock === "string") return say(unlock), 1;
  try {
    const env: GH.Env = { store: fileStore(path.join(dir, "store.json")), fetch: io.fetch };
    if (args.values.off) {
      GH.forgetRepo(env);
      GH.signOut(env);
      say("Signed out. The chat stays in this folder and in the repo; it just stops syncing.");
      return 0;
    }
    if (!GH.signedIn(env)) {
      const flow = await GH.startSignIn(env);
      say(`Open ${flow.verification_uri} and enter ${flow.user_code}`);
      await GH.finishSignIn(env, flow, undefined, io.sleep);
    }
    say(`Signed in to GitHub as ${await GH.login(env)}.`);
    const spec = args.positionals[0] ?? (GH.savedRepo(env) ? undefined : ((await GH.findRepo(env)) ?? undefined));
    if (spec) await GH.useRepo(env, spec);
    const repo = GH.savedRepo(env);
    if (!repo) {
      say(`No Beep repo found. Give the GitHub app access to your ${GH.REPO_NAME} repo (${GH.INSTALL_URL}), or make a private one (${GH.NEW_REPO_URL}), then run: beep github owner/name`);
      return 1;
    }
    say(`Syncing with ${repo.owner}/${repo.name}. The chat pulls and pushes from its next start.`);
    return 0;
  } catch (e) {
    say(`GitHub: ${(e as Error).message}`);
    return 1;
  } finally {
    unlock();
  }
}
