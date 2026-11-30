export interface CmdResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

/** What `git` runs on. Everything is injected, so tests run it on Node against real repos. */
export interface GitEnv {
  git: typeof import("isomorphic-git");
  /** An fs with `.promises`, as isomorphic-git takes it. */
  fs: unknown;
  /** The repo's path on `fs`, or null outside a repo. */
  dir: string | null;
  /** The folder name under /repos. */
  name: string | null;
  /** The shell's directory. */
  cwd: string;
  author(): Promise<{ name: string; email: string; timestamp?: number; timezoneOffset?: number }>;
  net?(): Record<string, unknown>;
  written?(): string[];
  noteWritten?(path: string): void;
  agentBranchName?(raw: string): string;
  /** clone, pull and push: `{ model: { error?, path?, ... } }` like a Squiggle tool result. */
  call(tool: "git_clone" | "git_pull" | "git_push", args: Record<string, unknown>, extra?: { pushBranch?: string }): Promise<{ model?: Record<string, any> }>;
  stdin?: string;
  help?: string;
  initDir?(arg?: string): { dir: string; path: string } | null;
  linkClone?(dest: string, repoPath: string): string | null;
}

export function parseArgs(argv: string[], spec?: string[]): { _: string[]; paths: string[] | null; multi: Record<string, (string | true)[]>; [k: string]: any };
export function gitDate(sig: { timestamp: number; timezoneOffset?: number }, kind?: string): string;
export const GIT_COMMANDS: string[];
export function runGit(argv: string[], env: GitEnv): Promise<CmdResult>;
