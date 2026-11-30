import type { CmdResult } from "./gitcli.js";

export interface GhEnv {
  /** A GitHub REST call: parsed JSON (or text with `text`), throwing with `.status` on an error. */
  gh(path: string, opts?: { method?: string; body?: unknown; accept?: string; text?: boolean }): Promise<any>;
  /** The origin of the repo the shell is in. */
  repo: { owner: string; name: string } | null;
  branch: string | null;
  login(): Promise<string>;
  repos?(): Promise<any[]>;
  /** Asks the user; resolves 'once' to go ahead. Absent: whatever needs asking is refused. */
  approve?(req: { kind: string; title: string; details?: string[]; grant?: string }): Promise<"once" | "always" | "deny">;
  exec?: ((cmd: string, opts?: { stdin?: string }) => Promise<CmdResult>) | null;
  git?: ((argv: string[]) => Promise<CmdResult>) | null;
  call?(tool: string, args: Record<string, unknown>): Promise<{ model?: Record<string, any> }>;
  readFile?(path: string): Promise<string | null>;
  isStorage?(owner: string, name: string): boolean;
  storageName?: string | null;
  stdin?: string;
  help?: string;
  tty?: boolean;
  ttyWidth?: number;
  now?(): Date;
}

export const GH_COMMANDS: Record<string, string[]>;
export function ttyTable(header: string[], rows: string[][], maxWidth?: number): string;
export function runGh(argv: string[], env: GhEnv): Promise<CmdResult>;
