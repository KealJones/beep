// Hooks: a standing rule like "always run the tests before you push" made into a step the harness runs itself, like a
// git pre-commit hook, so it holds even when the model forgets the rule. A front end with a shell runs them (the web
// app's bash tool); this file is what decides which hooks fire for a command, and in what order.

import type { Session, Turn } from "./chat.ts";
import { ownWords, sentencesOf } from "./registers.ts";

export interface Hook {
  /** Stable, from the hook's content, so adding the same hook twice finds the first. */
  id: string;
  when: "before" | "after";
  /** The command and the words that must follow it, like "git push" or "npm run build". */
  match: string;
  /** The shell command the hook runs. */
  run: string;
  /** The user's sentence it came from, word for word. */
  rule: string;
  /** "everywhere", or the folder it's for, like "/repos/tilde". */
  scope: string;
  /** Turned off by the user; kept so it can be turned back on. */
  off?: boolean;
}

/** The add_hook tool's definition, the same in every entry point; addHook runs it. */
export const HOOK_TOOL = {
  name: "add_hook",
  description:
    "Turn a standing rule about running something before or after a command into a hook. From then on, whenever a shell command matches, the hook's command runs right before or after it in the same shell, on its own, and its output comes back with the command's. It runs in the folder the command runs in. A before-hook that fails stops the command. After-hooks run only when the command succeeded. The user is asked before each hook is added. If it's unclear whether the rule is for one project or everywhere, ask the user first.",
  input_schema: {
    type: "object" as const,
    properties: {
      when: { type: "string", enum: ["before", "after"] },
      match: { type: "string", description: 'The command it hooks: the command name and the words that must be its first arguments, like "git push" or "npm run build". Options may sit between them (`git -C /repos/x push`).' },
      run: { type: "string", description: 'The shell command to run, like "npm test"' },
      rule: { type: "string", description: "The user's sentence that set the rule: one whole sentence from their current message or the last few, copied word for word" },
      scope: { type: "string", description: 'Where it applies: "everywhere", or the folder the rule names, like "/repos/tilde"' },
    },
    required: ["when", "match", "run", "rule"],
  },
};

/** The system prompt's line about hooks, for any entry point that offers add_hook. */
export const HOOK_NOTE =
  'When the user sets a standing rule to run something before or after a command ("always run the tests before you push"), call add_hook, so it runs on its own instead of depending on you remembering it.';

const words = (s: string) => s.trim().split(/\s+/).filter(Boolean);
const norm = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();
/** Whether a rule is one whole sentence of a message, exactly, apart from case and spacing. */
export const saidIn = (rule: string, text: string) => Boolean(norm(rule)) && sentencesOf(ownWords(text)).some((s) => norm(s) === norm(rule));
/** How many user messages before the current one a rule may come from. */
export const RULE_LOOKBACK = 3;
/** The user messages an add_hook rule may come from: the current one and the few before it. */
export const ruleSources = (turns: readonly Turn[], message: string): string[] => [
  ...turns.filter((t) => t.role === "user").slice(-RULE_LOOKBACK).map((t) => t.content),
  message,
];
/** Shell words a hook can't stand in for: keywords, and what the stand-in itself calls. */
const RESERVED = new Set("if then else elif fi case esac for select while until do done in function time coproc command builtin return __hook".split(" "));
/** Whether a shell function can stand in for this command name, so a hook on it can run. */
export const canHook = (name: string) => /^[A-Za-z_][\w.-]*$/.test(name) && !RESERVED.has(name);

/** The command name a hook's match starts with. */
export const hookCommand = (hook: Pick<Hook, "match">) => words(hook.match)[0] ?? "";

/** Options whose value is the next word, wherever they sit: `git -C dir`, `git -c key=value`. */
const TAKES_VALUE = new Set(["-C", "-c"]);

/**
 * Whether a command, as its words (argv[0] is the command name), matches: the same name, then the match's other words
 * as its first arguments, in order, with options skipped. So "git push" matches `git push -u origin x` and
 * `git -C /repos/x push`, not `git commit -m push`, `git log --grep push` or `git checkout push`.
 */
export function matchesCommand(match: string, argv: string[]): boolean {
  const [name, ...want] = words(match);
  if (!name || argv[0] !== name) return false;
  const args: string[] = [];
  for (let i = 1; i < argv.length && args.length < want.length; i++) {
    if (TAKES_VALUE.has(argv[i]!)) i++;
    else if (!argv[i]!.startsWith("-")) args.push(argv[i]!);
  }
  return want.every((w, i) => args[i] === w);
}

/** The folder a command runs in: `cwd`, or the folder after `-C` (`git -C dir push`). */
export function commandDir(argv: string[], cwd: string): string {
  const at = argv.indexOf("-C");
  const dir = at > 0 ? argv[at + 1] : undefined;
  if (!dir) return cwd;
  const parts = (dir.startsWith("/") ? dir : `${cwd}/${dir}`).split("/");
  const out: string[] = [];
  for (const p of parts) p === ".." ? out.pop() : p && p !== "." && out.push(p);
  return "/" + out.join("/");
}

const inScope = (scope: string, cwd: string) => scope === "everywhere" || cwd === scope || cwd.startsWith(scope.replace(/\/$/, "") + "/");

/** The hooks that fire for one command, run in `cwd`: turned on, in scope and matching, in the order they were added. */
export function firingHooks(hooks: readonly Hook[], when: Hook["when"], argv: string[], cwd: string): Hook[] {
  return hooks.filter((h) => !h.off && h.when === when && inScope(h.scope, cwd) && matchesCommand(h.match, argv));
}

/** `bash -c '…'` and `sh -c "…"`: a new shell, where hooks don't run, so its text doesn't count. */
const NEW_SHELL = /\b(?:bash|sh)\s+(?:-\w+\s+)*-c\s+(?:'[^']*'|"(?:[^"\\]|\\.)*"|\S+)/g;

/**
 * The turned-on hooks a shell line could fire: those whose command name shows up in it as a word. Loose on purpose,
 * so a line that runs the command inside a loop, a subshell or `$(…)` still counts. A front end checks these against
 * its permissions before the line runs, and lets no other hook fire. Text inside `bash -c '…'` doesn't count, since
 * hooks don't run in a new shell.
 */
export function hooksIn(hooks: readonly Hook[], line: string): Hook[] {
  line = line.replace(NEW_SHELL, " ");
  return hooks.filter((h) => {
    if (h.off) return false;
    const name = hookCommand(h).replace(/[.]/g, "\\.");
    return new RegExp(`(?<![\\w./-])${name}(?![\\w.-])`).test(line);
  });
}

function hashOf(s: string): string {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = (h * 33) ^ s.charCodeAt(i);
  return (h >>> 0).toString(36);
}

/**
 * add_hook's input, checked, as the hook it would add. `said` is ruleSources: the rule has to be one whole sentence of
 * the user's current message or the few before it, so only something the user just said can make a hook (not a web
 * page, a file, or a word picked out of an old message).
 */
export function parseHook(input: Record<string, unknown>, said: readonly string[]): { hook: Hook } | { error: string } {
  const str = (k: string) => (typeof input[k] === "string" ? (input[k] as string).trim() : "");
  const when = str("when");
  const match = words(str("match")).join(" ");
  const run = str("run");
  const rule = str("rule");
  let scope = str("scope") || "everywhere";
  if (when !== "before" && when !== "after") return { error: 'when must be "before" or "after".' };
  if (!match || !canHook(hookCommand({ match }))) return { error: 'match must start with a command name, like "git push".' };
  if (!run) return { error: "run must be the shell command to run." };
  if (!rule) return { error: "rule must be the user's sentence that set it, word for word." };
  if (words(rule).length < 3 || !said.some((s) => saidIn(rule, s)))
    return { error: "That rule isn't a sentence the user just wrote. Copy one whole sentence of theirs from this message or the last few, word for word; only the user can set a hook." };
  if (scope.toLowerCase() === "everywhere") scope = "everywhere";
  else if (!scope.startsWith("/")) return { error: 'scope must be "everywhere" or a folder like /repos/name.' };
  else scope = scope.replace(/\/+$/, "") || "/";
  return { hook: { id: `hook-${hashOf([when, match, run, scope].join("\n"))}`, when, match, run, rule, scope } };
}

/** The add_hook tool: parseHook, then adds the hook to `hooks` (in place). Adding a hook that's already there changes nothing. */
export function addHook(hooks: Hook[], input: Record<string, unknown>, said: readonly string[]): { hook: Hook; added: boolean; text: string } | { error: string } {
  const parsed = parseHook(input, said);
  if ("error" in parsed) return parsed;
  const { hook } = parsed;
  const old = hooks.find((h) => h.id === hook.id);
  if (old) return { hook: old, added: false, text: old.off ? `That hook is already there, turned off by the user. Only they can turn it back on.` : "That hook is already there." };
  hooks.push(hook);
  const where = hook.scope === "everywhere" ? "" : ` in ${hook.scope}`;
  return { hook, added: true, text: `Added: ${hook.when} \`${hook.match}\`${where}, \`${hook.run}\` runs on its own. The user sees it under their message and can turn it off.` };
}

/** Removes a hook. It's turned off first, so a command already running with it can't fire it. */
export function removeHook(hooks: Hook[], hook: Hook) {
  hook.off = true;
  const i = hooks.indexOf(hook);
  if (i >= 0) hooks.splice(i, 1);
}

/** Whether a value has a hook's shape. */
export function isHook(h: unknown): h is Hook {
  const o = h as Record<string, unknown> | null;
  return !!o && typeof o === "object" && (o.when === "before" || o.when === "after") && ["id", "match", "run", "rule", "scope"].every((k) => typeof o[k] === "string");
}

/**
 * Hooks from an imported export: only well-formed ones whose rule is a sentence the user wrote in the imported chat
 * (so each shows under its message), and all turned off, so the user turns on each one they want.
 */
export function importHooks(raw: unknown, history: readonly Session[]): Hook[] {
  if (!Array.isArray(raw)) return [];
  const said = (h: Hook) => history.some((s) => s.turns.some((t) => t.role === "user" && saidIn(h.rule, t.content)));
  return raw.filter(isHook).filter(said).map((h) => ({ id: h.id, when: h.when, match: h.match, run: h.run, rule: h.rule, scope: h.scope, off: true }));
}
