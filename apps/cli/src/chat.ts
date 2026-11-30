// `beep chat`: the chat in a terminal. Every message runs the web chat's own turn (apps/web/src/chat.ts sendTurn and
// runModel), so the profile, packet, prompt, tools and permission rules are the web app's; only the screen differs.
//
// Everything lives in one folder (~/.beep, or --dir), in the web app's shapes:
//   history.json, packets.json   what the browser keeps under beep:history and beep:packets
//   days/, turns/                what its GitHub sync commits (each turn's whole packet and tool records), and synced.json
//   home/, repos/                the shell's /home and /repos
//   permissions.json, spend.json, muted-rules.json, store.json   the browser's beep:permissions, beep:spend, beep:muted-rules, the rest
//   models/                      the search model, fetched once from Hugging Face and checked against core's pins

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline/promises";
import { parseArgs } from "node:util";
import * as git from "isomorphic-git";
import http from "isomorphic-git/http/node";
import { EMBED_FILES, type Embed, type Session } from "@beep/core";
import { MODELS, PROFILE, sendTurn, trimSteps, type Ask, type Step, type TurnResult } from "@beep/web/chat";
import { DEFAULT_PERMISSIONS, PRESETS, remember, type Permissions, type Preset, type Spend } from "@beep/web/permissions";
import { changedFiles, packetLabel, type Packets } from "@beep/web/github";
import { loadEmbedder } from "@beep/web/embedder";
import type { Disk } from "@beep/web/workspace";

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

The key comes from ANTHROPIC_API_KEY. In the chat, /exit or Ctrl-D quits; Ctrl-C stops a turn.`;

export interface ChatIO {
  /** The API (and everything else the tools reach); global fetch when left out. */
  fetch?: typeof fetch;
  env?: Record<string, string | undefined>;
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream & { isTTY?: boolean };
  /** Whether asks can be answered here; true when the input is a terminal. With none, anything that needs asking is refused. */
  interactive?: boolean;
  /** The search model; loaded from --dir/models (fetched once) when left out. */
  loadEmbed?: () => Promise<Embed | undefined>;
  now?: () => Date;
}

/** Runs `beep chat`; resolves to the exit code. */
export async function chat(argv: string[], io: ChatIO = {}): Promise<number> {
  const out = io.output ?? process.stdout;
  const write = (s: string) => void out.write(s + "\n");
  const tty = Boolean(out.isTTY);
  const dim = (s: string) => (tty ? `\x1b[2m${s}\x1b[22m` : s);
  const bold = (s: string) => (tty ? `\x1b[1m${s}\x1b[22m` : s);

  let args;
  try {
    args = parseArgs({ args: argv, options: { once: { type: "string" }, dir: { type: "string" }, model: { type: "string" }, ask: { type: "string" }, packet: { type: "boolean" }, help: { type: "boolean", short: "h" } } }).values;
  } catch (e) {
    write(`${(e as Error).message}\n\n${USAGE}`);
    return 1;
  }
  if (args.help) return write(USAGE), 0;
  if (args.ask && !(args.ask in PRESETS)) return write(`--ask takes ${Object.keys(PRESETS).join(", ")}.`), 1;
  const apiKey = (io.env ?? process.env).ANTHROPIC_API_KEY;
  if (!apiKey) return write("Set ANTHROPIC_API_KEY first."), 1;

  const dir = path.resolve(args.dir ?? path.join(os.homedir(), ".beep"));
  fs.mkdirSync(dir, { recursive: true });
  const file = (name: string) => path.join(dir, name);
  const history = readJson<Session[]>(file("history.json"), []);
  const packets = readJson<Packets>(file("packets.json"), {});
  const synced = readJson<Record<string, number>>(file("synced.json"), {});
  const perms: Permissions = { ...DEFAULT_PERMISSIONS, ...readJson<Partial<Permissions>>(file("permissions.json"), {}) };
  // --ask is for this run only; what gets saved is the "always allow" answers.
  const savedPreset = perms.preset;
  if (args.ask) perms.preset = args.ask as Preset;
  const savePerms = () => writeJson(file("permissions.json"), { ...perms, preset: savedPreset });
  const spendLog = readJson<Spend[]>(file("spend.json"), []).filter((s) => Date.now() - s.at < 3_600_000);
  const spend = { log: spendLog, record: (s: Spend) => (spendLog.push(s), writeJson(file("spend.json"), spendLog)) };
  const mutedRules = readJson<string[]>(file("muted-rules.json"), []);
  const store = fileStore(file("store.json"));
  const disk = folderDisk(dir);
  const doFetch = io.fetch ?? fetch;
  const model = args.model ?? MODELS[0]!;

  // The search model loads now and a send waits for it, like the web chat; a failed load is retried next send.
  let embedReady: Promise<Embed | undefined> | null = null;
  const embedder = () =>
    (embedReady ??= (io.loadEmbed ?? (() => cachedEmbedder(dir, doFetch, () => write(dim("Fetching the search model (first run only)…")))))().catch((err) => {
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
    rl!.setPrompt(prompt);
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
    write(`  ${bold(ask.label)}${ask.detail ? `\n${ask.detail.split("\n").map((l) => `    ${l}`).join("\n")}` : ""}`);
    if (!interactive) return write(dim("  Not allowed: nothing here can answer an ask (run in a terminal, or use --ask auto).")), false;
    const answer = ((await question(`  [y] allow${ask.fresh ? "" : ask.site ? `  [a] always allow ${ask.site}` : "  [a] always allow"}  [n] don't › `, true)) ?? "").trim().toLowerCase();
    if (answer === "a" && !ask.fresh) {
      const what = remember(perms, ask);
      savePerms();
      write(dim(`  Allowed, and won't ask again for ${what}.`));
      return true;
    }
    return answer === "y" || answer === "yes";
  };

  const turn = async (message: string): Promise<boolean> => {
    running = new AbortController();
    const shown = new Set<Step>();
    const show = (s: Step) => void (shown.has(s) || (shown.add(s), write(dim(`  ${stepLine(s)}`))));
    let result: TurnResult;
    try {
      const embed = await embedder();
      result = await sendTurn(history, message, {
        apiKey, model, now: io.now?.(), fetch: doFetch, store, disk, embed, permissions: perms, approve, spend, mutedRules, signal: running.signal,
        // Each tool call shows once it's done, so long turns show their progress.
        onStep: (steps) => steps.filter((s) => !s.running && s.output !== undefined).forEach(show),
      });
    } catch (err) {
      write(running.signal.aborted ? "Stopped. Nothing was saved, so you can send it again." : `Error: ${err instanceof Error ? err.message : err}`);
      return false;
    } finally {
      running = null;
    }
    result.steps.forEach(show);

    // Saved the way the web chat saves a turn: trimmed copies in packets.json, whole records in turns/.
    const key = `${result.sessionId}#${result.turn}`;
    packets[key] = {
      text: result.packet, tokens: result.packetTokens, model, raw: result.rawTurns,
      ...(result.prefetch.length ? { prefetch: trimSteps(result.prefetch) } : {}),
      ...(result.steps.length ? { steps: trimSteps(result.steps) } : {}),
      calls: result.calls, context: result.context,
    };
    writeJson(file("history.json"), history);
    writeJson(file("packets.json"), packets);
    for (const [name, text] of Object.entries(changedFiles(history, packets, synced, { [key]: result.steps, [`${key}:prefetch`]: result.prefetch }))) {
      fs.mkdirSync(path.dirname(file(name)), { recursive: true });
      fs.writeFileSync(file(name), text);
    }
    for (const s of history) synced[s.id] = s.turns.length;
    writeJson(file("synced.json"), synced);

    write(dim(`  ${packetLabel(packets[key]!)}`));
    if (args.packet) {
      if (result.packet) write(dim(indent(result.packet)));
      for (const p of result.prefetch) write(dim(`  ${stepLine(p)}\n${indent(p.output ?? "")}`));
    } else for (const p of result.prefetch) write(dim(`    ${stepLine(p)}`));
    write(`\n${result.answer}\n`);
    return true;
  };

  try {
    if (args.once !== undefined) return (await turn(args.once)) ? 0 : 1;
    embedder().catch(() => {});
    const turns = history.reduce((n, s) => n + s.turns.length, 0);
    write(dim(`Beep · ${model} · ${turns} turns in ${dir} · tools: ${PRESETS[perms.preset].toLowerCase()} · /exit or Ctrl-D to quit`));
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

/** One line for a tool call: the whole command for bash, the label otherwise. */
const stepLine = (s: Step) => (s.tool === "bash" && typeof s.input?.command === "string" ? `$ ${s.input.command.replace(/\s+/g, " ")}` : s.label) + (s.isError ? "  [error]" : "");
const indent = (text: string) => text.split("\n").map((l) => `    ${l}`).join("\n");

function readJson<T>(file: string, fallback: T): T {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) ?? fallback;
  } catch {
    return fallback;
  }
}
function writeJson(file: string, value: unknown) {
  // Written whole, then moved into place, so a crash mid-write can't leave half a file.
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(value, null, 2) + "\n");
  fs.renameSync(`${file}.tmp`, file);
}

/** The browser's localStorage for the rest of what the web chat keeps (like a GitHub sign-in), as one JSON file. */
function fileStore(file: string) {
  const data = readJson<Record<string, string>>(file, {});
  return {
    getItem: (k: string) => data[k] ?? null,
    setItem: (k: string, v: string) => ((data[k] = String(v)), writeJson(file, data)),
    removeItem: (k: string) => (delete data[k], writeJson(file, data)),
  };
}

/** The shell's disk: Node's fs rooted in `root`, so the shell's /home is <root>/home. Stands in for the browser's LightningFS. */
export function folderDisk(root: string): Disk {
  const promises = new Proxy(fs.promises, {
    get: (t, k) => {
      const f = (t as unknown as Record<string | symbol, unknown>)[k];
      return typeof f === "function" ? (p: unknown, ...rest: unknown[]) => f.call(t, typeof p === "string" ? path.join(root, p) : p, ...rest) : f;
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
