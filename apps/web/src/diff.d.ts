export function diffLines(a: string[], b: string[]): { op: " " | "-" | "+"; line: string }[];
export function countLines(before: string | null, after: string | null): { add: number; del: number } | null;
export function unifiedDiff(o: { path: string; before: string | null; after: string | null; oids?: string[]; context?: number; mode?: string }): string;
export function statLines(files: { path: string; add: number | null; del: number | null }[]): string;
