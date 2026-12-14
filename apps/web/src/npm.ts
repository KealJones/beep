// The `npm` command for the bash shell. Nothing is installed: dependencies load from esm.sh when a
// script imports them (see esm.ts), so `npm install` only checks package.json and says so. `npm run`
// runs the script's command line in the same shell, from the project root.

export type NpmPlan =
  | { kind: "text"; stdout: string; stderr?: string; exitCode: number }
  | { kind: "run"; line: string; name: string };

/** Parses package.json text; null when it's missing or not JSON. */
export function readScripts(json: string | null): { scripts: Record<string, string>; deps: Record<string, string> } | null {
  if (json == null) return null;
  try {
    const pkg = JSON.parse(json) as { scripts?: Record<string, string>; dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
    return { scripts: pkg.scripts ?? {}, deps: { ...pkg.devDependencies, ...pkg.dependencies } };
  } catch {
    return null;
  }
}

/** Decides what `npm argv…` does, given the package.json text in the current folder (or null). */
export function npmPlan(argv: string[], pkgJson: string | null): NpmPlan {
  const [sub, ...rest] = argv;
  const pkg = readScripts(pkgJson);
  if (!sub) return { kind: "text", stdout: "usage: npm install | npm run <script> | npm test | npm start\n", exitCode: 1 };
  if (["install", "i", "ci", "add"].includes(sub)) {
    if (!pkg) return { kind: "text", stdout: "", stderr: "npm: no package.json in this folder\n", exitCode: 1 };
    const count = Object.keys(pkg.deps).length;
    const note = count
      ? `${count} dependencies. Nothing is installed: scripts load them from esm.sh when they import them.`
      : "No dependencies listed. Nothing to install.";
    return { kind: "text", stdout: note + "\n", exitCode: 0 };
  }
  if (sub === "run" || sub === "run-script" || sub === "test" || sub === "t" || sub === "start") {
    if (!pkg) return { kind: "text", stdout: "", stderr: "npm: no package.json in this folder\n", exitCode: 1 };
    const name = sub === "run" || sub === "run-script" ? rest.find((a) => a !== "--") : sub === "t" ? "test" : sub;
    const names = Object.keys(pkg.scripts);
    if (!name) {
      const list = names.length ? names.map((n) => `  ${n}: ${pkg.scripts[n]}`).join("\n") : "  (no scripts)";
      return { kind: "text", stdout: `available scripts:\n${list}\n`, exitCode: 0 };
    }
    const line = pkg.scripts[name];
    if (line === undefined) return { kind: "text", stdout: "", stderr: `npm: missing script: ${name}\n`, exitCode: 1 };
    // Extra words after the script name go on the end, like npm does after "--".
    const extra = rest.filter((a) => a !== name && a !== "--");
    return { kind: "run", name, line: extra.length ? `${line} ${extra.map((a) => (/\s/.test(a) ? JSON.stringify(a) : a)).join(" ")}` : line };
  }
  return { kind: "text", stdout: "", stderr: `npm: unknown command ${sub}. Try npm install, npm run, npm test or npm start.\n`, exitCode: 1 };
}
