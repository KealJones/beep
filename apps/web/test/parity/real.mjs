// The real-Node half of the parity check: each case in cases.mjs, run with real node, npm and npx in a fresh clone
// at the pinned commit (real `npm ci` included). Writes apps/web/test/results/parity-real.json.
//   node apps/web/test/parity/real.mjs [repo …]
import { execSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { FIXTURE, REPOS } from "./cases.mjs";

const here = path.dirname(new URL(import.meta.url).pathname);
const outFile = path.join(here, "../results/parity-real.json");
const work = process.env.PARITY_DIR ?? "/tmp/beep-parity/real";
// --case "a,b": only those cases (npm ci still runs first, so the tools are there), merged into the results.
const ci = process.argv.indexOf("--case");
const onlyCases = ci > 0 ? process.argv[ci + 1].split(",") : null;
const only = process.argv.slice(2).filter((a, i, all) => a !== "--case" && all[i - 1] !== "--case");
const env = { ...process.env, CI: "true", NO_COLOR: "1", FORCE_COLOR: "0", npm_config_yes: "true", NODE_USE_ENV_PROXY: "1", GIT_LFS_SKIP_SMUDGE: "1" };

export function listFiles(dir) {
  const out = [];
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else out.push({ path: path.relative(dir, p), size: fs.statSync(p).size });
    }
  };
  if (fs.existsSync(dir)) walk(dir);
  return out.sort((a, b) => a.path.localeCompare(b.path));
}

const results = fs.existsSync(outFile) ? JSON.parse(fs.readFileSync(outFile, "utf8")) : { side: "real", repos: {} };
results.node = process.version;
results.npm = execSync("npm -v").toString().trim();
const targets = [...REPOS, { ...FIXTURE, fixture: true }].filter((r) => !only.length || only.includes(r.name));
for (const r of targets) {
  const dir = path.join(work, r.name);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  if (r.fixture) {
    fs.cpSync(path.join(here, "fixtures", r.name), dir, { recursive: true });
    execSync("git init -q && git add -A && git -c user.name=p -c user.email=p@p commit -qm fixture", { cwd: dir });
  } else {
    execSync(`git init -q && git remote add origin https://github.com/${r.repo}.git && git fetch -q --depth 1 origin ${r.sha} && git checkout -q FETCH_HEAD`, { cwd: dir, env });
  }
  const cases = onlyCases && results.repos[r.name]?.sha === (r.sha ?? "fixture") ? results.repos[r.name].cases : {};
  for (const c of r.cases) {
    if (onlyCases && !onlyCases.includes(c.id) && c.id !== "npm ci") continue;
    const t0 = Date.now();
    const p = spawnSync("bash", ["-c", c.cmd], { cwd: dir, env: { ...env, GIT_AUTHOR_NAME: "p", GIT_AUTHOR_EMAIL: "p@p", GIT_COMMITTER_NAME: "p", GIT_COMMITTER_EMAIL: "p@p" }, encoding: "utf8", maxBuffer: 64 << 20, timeout: 15 * 60_000 });
    cases[c.id] = { cmd: c.cmd, exit: p.status ?? 1, stdout: p.stdout.slice(-200_000), stderr: p.stderr.slice(-50_000), ms: Date.now() - t0, ...(c.out ? { files: listFiles(path.join(dir, c.out)) } : {}) };
    console.log(`${r.name}: ${c.id} → exit ${cases[c.id].exit} in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  }
  results.repos[r.name] = { sha: r.sha ?? "fixture", cases };
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, JSON.stringify(results, null, 1) + "\n");
  fs.rmSync(dir, { recursive: true, force: true });
}
console.log(`wrote ${outFile}`);
