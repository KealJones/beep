// `beep chat`: the chat in a terminal. Every message runs the web chat's own turn (apps/web/src/chat.ts sendTurn and
// runModel), so the profile, packet, prompt, tools and permission rules are the web app's; only the screen differs.
//
// Everything lives in one folder (~/.beep, or --dir), in the web app's shapes:
//   log.json, packets.json       the turn log and packets, keyed by turn ID, as the browser keeps them in IndexedDB
//   offers.json                  the offers ledger (core's loops.ts), caught up after every turn
//                                (a history.json of per-day sessions from before the log moves in, kept as history.json.migrated)
//   days/, turns/                what its GitHub sync commits (each exchange's whole packet and tool records), and
//                                synced.json, the IDs of messages already written there
//   home/, repos/                the shell's /home and /repos
//   permissions.json, spend.json, muted-rules.json, store.json   the browser's beep:permissions, beep:spend, beep:muted-rules, the rest
//   models/                      the search model, fetched once from Hugging Face and checked against core's pins
//   lock                         held while a chat runs, so two can't overwrite each other's turns

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline/promises";
import { parseArgs } from "node:util";
import * as git from "isomorphic-git";
import http from "isomorphic-git/http/node";
import { EMBED_FILES, isTurnId, mergeTurns, migrateDays, orderLog, rebuildLedger, updateLedger, type Embed, type LogTurn, type Provider, type Session } from "@beep/core";
import { MODELS, packetRecord, PROFILE, sendTurn, type Ask, type Step, type TurnResult } from "@beep/web/chat";
import { DEFAULT_PERMISSIONS, PRESETS, remember, type Permissions, type Preset, type Spend } from "@beep/web/permissions";
import { changedFiles, packetLabel, type Packets } from "@beep/web/github";
import { isLedger, rekey } from "@beep/web/store";
import { loadEmbedder } from "@beep/web/embedder";
import type { Disk } from "@beep/web/workspace";
import { guardedFetch } from "./fetch.ts";
import { claudeProvider } from "./claude.ts";

export const USAGE = `Usage: beep chat [options]

An endless chat in the terminal. Each message gets a fresh packet built from the whole history.

Options:
  --once "message"   Send one message, print the answer and exit
  --dir <folder>     Where history, records and the shell's files live (default ~/.beep)
  --model <name>     ${MODELS.join(", ")} (default ${MODELS[0]})
  --ask <preset>     When to ask before a tool call, as the web app's presets do: ask (every call),
                     risky (deleting or overwriting files, GitHub writes) or auto (never, except
                     GitHub writes the web app always asks about). Default: preset in permissions.json, else risky
  --packet           Show each turn's whole packet and its lookups, not just a summary line
  --claude <bin>     Run on your Claude plan through Claude Code (\`<bin> -p\`, usually \`claude\`), even with a key set

With ANTHROPIC_API_KEY set, it uses the API; without one, it runs on your Claude plan through \`claude -p\`, the
way the evals do, so Claude Code has to be installed and logged in. In the chat, /exit or Ctrl-D quits; Ctrl-C stops a turn.
The tools (curl, wiki, git, gh) refuse loopback, private, link-local and cloud-metadata addresses unless you
allow that one call, whatever the preset, since unlike a browser page a terminal could read them.`;

export interface ChatIO {
  /** The Anthropic API and the search model's download; global fetch when left out. */
  fetch?: typeof fetch;
  /** What the tools fetch with; global fetch behind the local-address check when left out. */
  toolFetch?: typeof fetch;
  env?: Record<string, string | undefined>;
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream & { isTTY?: boolean };
  /** Whether asks can be answered here; true when the input is a terminal. With none, anything that needs asking is refused. */
  interactive?: boolean;
  /** The search model; loaded from --dir/models (fetched once) when left out. */
  loadEmbed?: () => Promise<Embed | undefined>;
  now?: () => Date;
}

/**
 * Control characters as visible escapes (\r, \x1b, ‮…), so nothing printed can move the cursor, restyle the
 * terminal, set its title or clipboard, or reorder text to hide part of an ask. Newlines stay.
 */
export const visible = (s: string) =>
  s.replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f؜‎‏‪-‮⁦-⁩]/g, (c) => {
    const n = c.charCodeAt(0);
    return c === "\t" ? "\\t" : c === "\r" ? "\\r" : n < 0x100 ? `\\x${n.toString(16).padStart(2, "0")}` : `\\u${n.toString(16).padStart(4, "0")}`;
  });

/** Runs `beep chat`; resolves to the exit code. */
export async function chat(argv: string[], io: ChatIO = {}): Promise<number> {
  const out = io.output ?? process.stdout;
  const tty = Boolean(out.isTTY);
  /** Prints a line, with every control character in it made visible first; styling goes on after. */
  const say = (text: string, style?: "dim" | "bold") => {
    const s = visible(text);
    void out.write((tty && style ? `\x1b[${style === "dim" ? 2 : 1}m${s}\x1b[22m` : s) + "\n");
  };

  let args;
  try {
    args = parseArgs({ args: argv, options: { once: { type: "string" }, dir: { type: "string" }, model: { type: "string" }, ask: { type: "string" }, packet: { type: "boolean" }, claude: { type: "string" }, help: { type: "boolean", short: "h" } } }).values;
  } catch (e) {
    say(`${(e as Error).message}\n\n${USAGE}`);
    return 1;
  }
  if (args.help) return say(USAGE), 0;
  if (args.ask && !(args.ask in PRESETS)) return say(`--ask takes ${Object.keys(PRESETS).join(", ")}.`), 1;
  const key = (io.env ?? process.env).ANTHROPIC_API_KEY;
  // No key, or --claude: the plan through `claude -p`. Nothing in the turn reads the key then (no review, no look-back here).
  const provider = key && args.claude === undefined ? undefined : claudeProvider(args.claude || undefined);
  const apiKey = provider ? "" : key!;

  const dir = path.resolve(args.dir ?? path.join(os.homedir(), ".beep"));
  fs.mkdirSync(dir, { recursive: true });
  const unlock = lock(dir);
  if (typeof unlock === "string") return say(unlock), 1;
  try {
    return await run(dir, apiKey, provider, args);
  } catch (e) {
    say((e as Error).message);
    return 1;
  } finally {
    unlock();
  }

  async function run(dir: string, apiKey: string, provider: Provider | undefined, args: { once?: string; model?: string; ask?: string; packet?: boolean }): Promise<number> {
    const file = (name: string) => path.join(dir, name);
    // A file that's there but can't be read stops everything here, before anything is written over it.
    const { log, packets, synced } = openFolder(file);
    // A deep copy: "always allow" adds to perms.tools, which a shallow copy would share with DEFAULT_PERMISSIONS.
    const perms: Permissions = { ...structuredClone(DEFAULT_PERMISSIONS), ...readJson<Partial<Permissions>>(file("permissions.json"), {}) };
    const spendLog = readJson<Spend[]>(file("spend.json"), []).filter((s) => Date.now() - s.at < 3_600_000);
    const mutedRules = readJson<string[]>(file("muted-rules.json"), []);
    const store = fileStore(file("store.json"));
    const savedOffers = readJson<object>(file("offers.json"), {});
    const offers = isLedger(savedOffers) ? savedOffers : rebuildLedger(log);
    // --ask is for this run only; what gets saved is the "always allow" answers.
    const savedPreset = perms.preset;
    if (args.ask) perms.preset = args.ask as Preset;
    const savePerms = () => writeJson(file("permissions.json"), { ...perms, preset: savedPreset });
    const spend = { log: spendLog, record: (s: Spend) => (spendLog.push(s), writeJson(file("spend.json"), spendLog)) };
    const disk = folderDisk(dir);
    const doFetch = io.fetch ?? fetch;
    const model = args.model ?? MODELS[0]!;

    // The search model loads now and a send waits for it, like the web chat; a failed load is retried next send.
    let embedReady: Promise<Embed | undefined> | null = null;
    const embedder = () =>
      (embedReady ??= (io.loadEmbed ?? (() => cachedEmbedder(dir, doFetch, () => say("Fetching the search model (first run only)…", "dim"))))().catch((err) => {
        embedReady = null;
        throw new Error(`Couldn't load the search model: ${err instanceof Error ? err.message : err}`);
      }));

    const input = io.input ?? process.stdin;
    const interactive = io.interactive ?? Boolean((input as { isTTY?: boolean }).isTTY);
    // A chat reads messages from the input (a terminal or a pipe); --once reads it only to answer asks.
    const rl = interactive || args.once === undefined ? readline.createInterface({ input, output: out, terminal: interactive && tty }) : null;
    // Lines typed (or piped) during a turn wait their turn as messages. An ask takes only a line typed after it shows,
    // so a message typed ahead never answers it by accident.
    const queued: string[] = [];
    let waiting: ((line: string | null) => void) | null = null;
    let ended = !rl;
    rl?.on("line", (l) => (waiting ? (waiting(l), (waiting = null)) : queued.push(l)));
    rl?.on("close", () => ((ended = true), waiting?.(null), (waiting = null)));
    const question = (prompt: string, ask = false): Promise<string | null> => {
      if (!ask && queued.length) return Promise.resolve(queued.shift()!);
      if (ended) return Promise.resolve(null);
      const line = new Promise<string | null>((r) => (waiting = r));
      rl!.setPrompt(visible(prompt));
      rl!.prompt();
      return line;
    };
    let running: AbortController | null = null;
    // Ctrl-C stops a running turn (an open ask counts as "don't"), else quits.
    rl?.on("SIGINT", () => {
      if (!running) return rl.close();
      running.abort();
      waiting?.(null);
      waiting = null;
    });

    /** An ask, answered at the prompt; refused when there's no one to ask. */
    const approve = async (ask: Ask): Promise<boolean> => {
      say(`  ${ask.label}`, "bold");
      if (ask.detail) say(indent(ask.detail));
      if (!interactive) return say("  Not allowed: nothing here can answer an ask (run in a terminal, or use --ask auto).", "dim"), false;
      const answer = ((await question(`  [y] allow${ask.fresh ? "" : ask.site ? `  [a] always allow ${ask.site}` : "  [a] always allow"}  [n] don't › `, true)) ?? "").trim().toLowerCase();
      if (answer === "a" && !ask.fresh) {
        say(`  Allowed, and won't ask again for ${remember(perms, ask)}.`, "dim");
        savePerms();
        return true;
      }
      return answer === "y" || answer === "yes";
    };
    // Every preset asks before a tool reaches a local address, and "always" isn't offered.
    const toolFetch = io.toolFetch ?? guardedFetch((url, address) => approve({ tool: "local_network", label: "Read a local or private network address?", detail: `${url} (${address})`, fresh: true }));

    const turn = async (message: string): Promise<boolean> => {
      running = new AbortController();
      const shown = new Set<Step>();
      const show = (s: Step) => void (shown.has(s) || (shown.add(s), say(`  ${stepLine(s)}`, "dim")));
      let result: TurnResult;
      try {
        const embed = await embedder();
        result = await sendTurn(log, message, {
          apiKey, provider, model, now: io.now?.(), fetch: doFetch, toolFetch, store, disk, embed, permissions: perms, approve, spend, mutedRules, offers, signal: running.signal,
          // Each tool call shows once it's done, so long turns show their progress.
          onStep: (steps) => steps.filter((s) => !s.running && s.output !== undefined).forEach(show),
        });
      } catch (err) {
        say(running.signal.aborted ? "Stopped. Nothing was saved, so you can send it again." : `Error: ${err instanceof Error ? err.message : err}`);
        return false;
      } finally {
        running = null;
      }
      result.steps.forEach(show);

      // Saved the way the web chat saves a turn: trimmed copies in packets.json, whole records in turns/.
      const key = result.message.id;
      packets[key] = packetRecord(result, model);
      writeJson(file("log.json"), log);
      writeJson(file("packets.json"), packets);
      writeJson(file("offers.json"), updateLedger(offers, log));
      for (const [name, text] of Object.entries(changedFiles(log, packets, synced, { [key]: result.steps, [`${key}:prefetch`]: result.prefetch }))) {
        fs.mkdirSync(path.dirname(file(name)), { recursive: true });
        fs.writeFileSync(file(name), text);
      }
      for (const t of log) if (t.role === "user") synced.add(t.id);
      writeJson(file("synced.json"), [...synced]);

      say(`  ${packetLabel(packets[key]!)}`, "dim");
      if (args.packet) {
        if (result.packet) say(indent(result.packet), "dim");
        for (const p of result.prefetch) say(`  ${stepLine(p)}\n${indent(p.output ?? "")}`, "dim");
      } else for (const p of result.prefetch) say(`    ${stepLine(p)}`, "dim");
      say(`\n${result.answer}\n`);
      return true;
    };

    try {
      if (args.once !== undefined) return (await turn(args.once)) ? 0 : 1;
      embedder().catch(() => {});
      say(`Beep · ${model} · ${log.length} turns in ${dir} · tools: ${PRESETS[perms.preset].toLowerCase()} · /exit or Ctrl-D to quit`, "dim");
      for (;;) {
        const line = await question(tty ? "› " : "");
        if (line === null || line.trim() === "/exit" || line.trim() === "/quit") break;
        if (line.trim()) await turn(line.trim());
      }
      return 0;
    } finally {
      rl?.close();
    }
  }
}

/** One line for a tool call: the whole command for bash, the label otherwise. */
const stepLine = (s: Step) => (s.tool === "bash" && typeof s.input?.command === "string" ? `$ ${s.input.command.replace(/\s+/g, " ")}` : s.label) + (s.isError ? "  [error]" : "");
const indent = (text: string) => text.split("\n").map((l) => `    ${l}`).join("\n");

/**
 * The folder's turn log, packets and synced IDs. A history.json of per-day sessions (from before the turn log) moves
 * into the log by core's migration, and is then kept as history.json.migrated; packets and synced counts kept under
 * its old `<day>#<index>` keys move to the turn IDs. Anything unreadable throws before anything is written.
 */
export function openFolder(file: (name: string) => string): { log: LogTurn[]; packets: Packets; synced: Set<string> } {
  const saved = readJson<LogTurn[]>(file("log.json"), []);
  if (!saved.every((t) => isTurnId(t?.id) && typeof t.at === "string" && (t.role === "user" || t.role === "assistant") && typeof t.content === "string"))
    throw new Error(`Couldn't read ${file("log.json")}: a turn without an ID, time, role or text. Fix it or move it away; nothing was changed.`);
  const log = orderLog(saved);
  const packets = readJson<Packets>(file("packets.json"), {});
  const old = fs.existsSync(file("history.json")) ? readJson<Session[]>(file("history.json"), []) : undefined;
  if (old) {
    try {
      mergeTurns(log, migrateDays(old));
    } catch (e) {
      throw new Error(`Couldn't read ${file("history.json")}: ${(e as Error).message} Fix it or move it away; nothing was changed.`);
    }
  }
  rekey(log, packets);
  const syncedRaw = readJson<string[] | Record<string, number>>(file("synced.json"), []);
  // Old per-day counts: the first `count` turns of each day were written.
  const synced = new Set(
    Array.isArray(syncedRaw)
      ? syncedRaw
      : log.flatMap((t) => {
          const at = t.legacy?.lastIndexOf("#") ?? -1;
          return t.role === "user" && t.legacy && Number(t.legacy.slice(at + 1)) < (syncedRaw[t.legacy.slice(0, at)] ?? 0) ? [t.id] : [];
        }),
  );
  if (old || !Array.isArray(syncedRaw)) {
    writeJson(file("log.json"), log);
    writeJson(file("packets.json"), packets);
    writeJson(file("synced.json"), [...synced]);
    if (old) fs.renameSync(file("history.json"), file("history.json.migrated"));
  }
  return { log, packets, synced };
}

/** The file's JSON; `fallback` only when there's no file. Anything else unreadable throws, so nothing gets written over it. */
export function readJson<T>(file: string, fallback: T): T {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (e) {
    if ((e as { code?: string }).code === "ENOENT") return fallback;
    throw new Error(`Couldn't read ${file}: ${(e as Error).message}. Nothing was changed.`);
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (e) {
    throw new Error(`Couldn't read ${file}: ${(e as Error).message}. Fix it or move it away; nothing was changed.`);
  }
  if (typeof value !== "object" || value === null || Array.isArray(value) !== Array.isArray(fallback))
    throw new Error(`Couldn't read ${file}: expected ${Array.isArray(fallback) ? "a list" : "an object"}. Fix it or move it away; nothing was changed.`);
  return value as T;
}
function writeJson(file: string, value: unknown) {
  // Written whole, then moved into place, so a crash mid-write can't leave half a file.
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(value, null, 2) + "\n");
  fs.renameSync(`${file}.tmp`, file);
}

/**
 * Takes <dir>/lock for this process, so a second chat on the same folder can't load the history, then save over the
 * first one's turns. Returns the release, or why it couldn't. A lock left by a process that's gone is taken over.
 */
export function lock(dir: string): (() => void) | string {
  const file = path.join(dir, "lock");
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fs.writeFileSync(file, String(process.pid), { flag: "wx" });
      const release = () => {
        process.off("exit", release);
        try {
          if (fs.readFileSync(file, "utf8") === String(process.pid)) fs.unlinkSync(file);
        } catch {
          // Already gone.
        }
      };
      process.on("exit", release);
      return release;
    } catch (e) {
      if ((e as { code?: string }).code !== "EEXIST") throw e;
    }
    const pid = Number(fs.readFileSync(file, "utf8").trim());
    // An empty file is one being written right now, so it counts as held.
    if (!pid || alive(pid)) return `Another beep chat${pid ? ` (pid ${pid})` : ""} is using ${dir}. Close it first, or use another folder with --dir.`;
    fs.rmSync(file, { force: true });
  }
  return `Couldn't lock ${dir}.`;
}
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as { code?: string }).code === "EPERM";
  }
};

/** The browser's localStorage for the rest of what the web chat keeps (like a GitHub sign-in), as one JSON file. */
function fileStore(file: string) {
  const data = readJson<Record<string, string>>(file, {});
  return {
    getItem: (k: string) => data[k] ?? null,
    setItem: (k: string, v: string) => ((data[k] = String(v)), writeJson(file, data)),
    removeItem: (k: string) => (delete data[k], writeJson(file, data)),
  };
}

/**
 * The shell's disk: Node's fs rooted in `root`, so the shell's /home is <root>/home. Stands in for the browser's
 * LightningFS. Every path stays inside `root`. A symlink (a clone's checkout makes them) is written as a plain file
 * holding its target, like git's core.symlinks=false, so a cloned link can never point the shell at a file outside.
 */
export function folderDisk(root: string): Disk {
  const inside = (p: string) => {
    const full = path.join(root, p);
    if (full !== root && !full.startsWith(root + path.sep)) throw Object.assign(new Error(`EACCES: permission denied, outside the folder '${p}'`), { code: "EACCES" });
    return full;
  };
  const twoPaths = new Set(["rename", "link", "copyFile", "cp"]);
  const promises = new Proxy(fs.promises, {
    get: (t, k) => {
      if (k === "symlink") return async (target: string, p: string) => t.writeFile(inside(p), String(target));
      const f = (t as unknown as Record<string | symbol, unknown>)[k];
      if (typeof f !== "function") return f;
      return async (...args: unknown[]) => f.apply(t, args.map((a, i) => (typeof a === "string" && (i === 0 || (i === 1 && twoPaths.has(String(k)))) ? inside(a) : a)));
    },
  });
  return { fs: { promises } as unknown as Disk["fs"], git, http };
}

/** The web chat's loadEmbedder (pinned files, sha256-checked), with the files kept under <dir>/models so they're fetched once. */
async function cachedEmbedder(dir: string, doFetch: typeof fetch, onDownload: () => void): Promise<Embed | undefined> {
  const models = path.join(dir, "models");
  const cached = (async (url: string | URL | Request, init?: RequestInit) => {
    const m = /huggingface\.co\/minishlab\/([^/]+)\/resolve\/([^/]+)\/(.+)$/.exec(String(url));
    if (!m) return doFetch(url, init);
    const file = path.join(models, m[1]!, m[2]!, m[3]!);
    if (fs.existsSync(file)) return new Response(fs.readFileSync(file));
    if (m[3] === "model.safetensors") onDownload();
    const res = await doFetch(url, init);
    if (!res.ok) return res;
    const bytes = new Uint8Array(await res.arrayBuffer());
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, bytes);
    return new Response(bytes);
  }) as typeof fetch;
  try {
    return await loadEmbedder(PROFILE, cached);
  } catch (err) {
    // A bad download fails its checksum: drop it so the next try fetches it again.
    for (const name of Object.keys(EMBED_FILES)) fs.rmSync(path.join(models, name), { recursive: true, force: true });
    throw err;
  }
}
