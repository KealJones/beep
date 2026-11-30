// Hooks: a standing rule like "always run the tests before you push" made into a step the harness runs itself, like a
// git pre-commit hook, so it holds even when the model forgets the rule. A front end with a shell runs them (the web
// app's bash tool); this file is what decides which hooks fire for a command, and in what order.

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
    "Turn a standing rule about running something before or after a command into a hook. From then on, whenever a shell command matches, the hook's command runs right before or after it in the same shell, on its own, and its output comes back with the command's. A before-hook that fails stops the command. After-hooks run only when the command succeeded. If it's unclear whether the rule is for one project or everywhere, ask the user first.",
  input_schema: {
    type: "object" as const,
    properties: {
      when: { type: "string", enum: ["before", "after"] },
      match: { type: "string", description: 'The command it hooks: the command name and the words that must follow it, like "git push" or "git commit". Other arguments may sit between them.' },
      run: { type: "string", description: 'The shell command to run, like "npm test"' },
      rule: { type: "string", description: "The user's sentence that set the rule, copied word for word" },
      scope: { type: "string", description: 'Where it applies: "everywhere", or the folder the rule names, like "/repos/tilde"' },
    },
    required: ["when", "match", "run", "rule"],
  },
};

/** The system prompt's line about hooks, for any entry point that offers add_hook. */
export const HOOK_NOTE =
  'When the user sets a standing rule to run something before or after a command ("always run the tests before you push"), call add_hook, so it runs on its own instead of depending on you remembering it.';

const words = (s: string) => s.trim().split(/\s+/).filter(Boolean);
const squash = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
/** Whether a rule sentence is in a message, ignoring case, spacing and punctuation. */
export const saidIn = (rule: string, text: string) => Boolean(squash(rule)) && squash(text).includes(squash(rule));
/** Shell words a hook can't stand in for: keywords, and what the stand-in itself calls. */
const RESERVED = new Set("if then else elif fi case esac for select while until do done in function time coproc command builtin return __hook".split(" "));
/** Whether a shell function can stand in for this command name, so a hook on it can run. */
export const canHook = (name: string) => /^[A-Za-z_][\w.-]*$/.test(name) && !RESERVED.has(name);

/** The command name a hook's match starts with. */
export const hookCommand = (hook: Pick<Hook, "match">) => words(hook.match)[0] ?? "";

/**
 * Whether a command, as its words (argv[0] is the command name), matches: the same name, then the match's other words
 * among its arguments in that order, each a whole argument. So "git push" matches `git push -u origin x` and
 * `git -C /repos/x push`, not `git commit -m "push it"`.
 */
export function matchesCommand(match: string, argv: string[]): boolean {
  const [name, ...want] = words(match);
  if (!name || argv[0] !== name) return false;
  let i = 1;
  for (const w of want) {
    while (i < argv.length && argv[i] !== w) i++;
    if (i++ >= argv.length) return false;
  }
  return true;
}

const inScope = (scope: string, cwd: string) => scope === "everywhere" || cwd === scope || cwd.startsWith(scope.replace(/\/$/, "") + "/");

/** The hooks that fire for one command, run in `cwd`: turned on, in scope and matching, in the order they were added. */
export function firingHooks(hooks: readonly Hook[], when: Hook["when"], argv: string[], cwd: string): Hook[] {
  return hooks.filter((h) => !h.off && h.when === when && inScope(h.scope, cwd) && matchesCommand(h.match, argv));
}

/**
 * The turned-on hooks a shell line could fire: those whose command name shows up in it as a word. Loose on purpose,
 * so a line that runs the command inside a loop, a subshell or `$(…)` still counts. A front end checks these against
 * its permissions before the line runs, and lets no other hook fire.
 */
export function hooksIn(hooks: readonly Hook[], line: string): Hook[] {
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
 * The add_hook tool: checks the input and adds the hook to `hooks` (in place). `said` is the user's own messages; the
 * rule has to be one of their sentences, so only something the user said can make a hook (not a web page or a file).
 * Adding a hook that's already there changes nothing.
 */
export function addHook(hooks: Hook[], input: Record<string, unknown>, said: readonly string[]): { hook: Hook; added: boolean; text: string } | { error: string } {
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
  if (!said.some((s) => saidIn(rule, s))) return { error: "That rule isn't in anything the user said. Copy their sentence word for word; only the user can set a hook." };
  if (scope.toLowerCase() === "everywhere") scope = "everywhere";
  else if (!scope.startsWith("/")) return { error: 'scope must be "everywhere" or a folder like /repos/name.' };
  else scope = scope.replace(/\/+$/, "") || "/";
  const id = `hook-${hashOf([when, match, run, scope].join("\n"))}`;
  const old = hooks.find((h) => h.id === id);
  const where = scope === "everywhere" ? "" : ` in ${scope}`;
  if (old) return { hook: old, added: false, text: old.off ? `That hook is already there, turned off by the user. Only they can turn it back on.` : "That hook is already there." };
  const hook: Hook = { id, when, match, run, rule, scope };
  hooks.push(hook);
  return { hook, added: true, text: `Added: ${when} \`${match}\`${where}, \`${run}\` runs on its own. The user sees it under their message and can turn it off.` };
}
