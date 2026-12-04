// Typecheck beep without a real node_modules, for sandboxes like beep's own
// browser shell where `npm install` isn't available.
//
//   node scripts/sandbox-typecheck.mjs [repoRoot]
//
// Uses the TypeScript compiler API. Project files are read from disk; lib files
// and package type definitions are fetched from jsDelivr into memory, pinned to
// the versions in package-lock.json. Workspace packages (@beep/*) are mapped to
// their source via package.json "exports". Close to `npm run typecheck`, but CI
// is still the source of truth.
//
// Why `process` is hidden while TypeScript loads: in the sandbox, any script that
// mentions `process` gets a `process` global, so TypeScript assumes real Node and
// tries to load node:fs internals, which fails. Hiding it during import avoids that.
const __P = globalThis.process; try { delete globalThis.process; } catch {} if (globalThis.process) globalThis.process = undefined;
const ts = (await import("typescript")).default;
globalThis.process = __P;
import fs from "node:fs";
import path from "node:path";

const root = path.resolve(process.argv[2] ?? ".");
const lock = JSON.parse(await fs.promises.readFile(path.join(root, "package-lock.json"), "utf8"));
const TSV = lock.packages["node_modules/typescript"].version;
const mem = new Map(); // abs path -> text
const CDN = "https://cdn.jsdelivr.net/npm/";
const versionOf = (p) => lock.packages[`node_modules/${p}`]?.version ?? "latest";

async function get(url) { const r = await fetch(url); if (!r.ok) throw new Error(`${r.status} ${url}`); return r.text(); }

// lib files (follow /// <reference lib>)
const libDir = "/__ts/lib/";
async function loadLib(name, seen = new Set()) {
  if (seen.has(name)) return; seen.add(name);
  const text = await get(`${CDN}typescript@${TSV}/lib/${name}`);
  mem.set(libDir + name, text);
  const refs = [...text.matchAll(/<reference lib="([^"]+)"/g)].map((m) => `lib.${m[1].toLowerCase()}.d.ts`);
  await Promise.all(refs.map((r) => loadLib(r, seen)));
}

// package types
const loadedPkgs = new Set();
async function loadPkg(name) {
  if (loadedPkgs.has(name)) return; loadedPkgs.add(name);
  const v = versionOf(name);
  let meta;
  try { meta = JSON.parse(await get(`https://data.jsdelivr.com/v1/packages/npm/${name}@${v}?structure=flat`)); }
  catch { return false; }
  const files = meta.files.map((f) => f.name).filter((f) => /\.d\.[cm]?ts$/.test(f) || /(^|\/)package\.json$/.test(f));
  const base = path.join(root, "node_modules", name);
  for (let i = 0; i < files.length; i += 40)
    await Promise.all(files.slice(i, i + 40).map(async (f) => mem.set(base + f, await get(`${CDN}${name}@${meta.version}${f}`))));
  return true;
}

// project files
async function walk(dir, out) {
  for (const e of await fs.promises.readdir(dir, { withFileTypes: true })) {
    if (e.name === "node_modules" || e.name === ".git") continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) await walk(p, out);
    else if (/\.(ts|tsx|mts|cts|json)$/.test(e.name)) out.push(p);
  }
}
const proj = []; await walk(root, proj);
await Promise.all(proj.map(async (p) => mem.set(p, await fs.promises.readFile(p, "utf8"))));

const cfgText = mem.get(path.join(root, "tsconfig.json"));
// expand include globs by hand (simple dir/* patterns)
const cfgJson = ts.parseConfigFileTextToJson("tsconfig.json", cfgText).config;
const dirs = new Set(), allDirs = new Set();
for (const f of mem.keys()) for (let d = path.dirname(f); d !== "/" ; d = path.dirname(d)) allDirs.add(d);
allDirs.add("/");
function globToRe(g) { return new RegExp("^" + path.join(root, g).replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]+") + "/"); }
const incRes = cfgJson.include.map(globToRe);
const rootNames = proj.filter((p) => /\.tsx?$/.test(p) && incRes.some((re) => re.test(p)));
const parsed = ts.convertCompilerOptionsFromJson(cfgJson.compilerOptions, root);
// map workspace packages (@beep/*) to their source via package.json "exports"
const rootPkg = JSON.parse(mem.get(path.join(root, "package.json")));
const wsRes = (rootPkg.workspaces ?? []).map((g) => new RegExp("^" + g.replaceAll(".", "\\.").replaceAll("*", "[^/]+") + "$"));
const paths = {};
for (const f of mem.keys()) {
  if (!f.endsWith("/package.json")) continue;
  const dir = path.relative(root, path.dirname(f));
  if (!wsRes.some((re) => re.test(dir))) continue;
  const { name, exports: ex } = JSON.parse(mem.get(f));
  if (typeof ex === "string") paths[name] = ["./" + path.join(dir, ex)];
  else if (ex && typeof ex === "object")
    for (const [k, v] of Object.entries(ex)) if (typeof v === "string") paths[path.join(name, k)] = ["./" + path.join(dir, v)];
}
const options = { ...parsed.options, paths, baseUrl: undefined };

await loadLib(ts.getDefaultLibFileName(options));
for (const t of options.types ?? []) await loadPkg(`@types/${t}`);
for (const n of Object.keys(lock.packages)) if (n.startsWith("node_modules/@types/") && !n.slice(13).includes("node_modules")) await loadPkg(n.slice(13));

function host() {
  return {
    getSourceFile: (f, lv) => { const t = mem.get(f); return t === undefined ? undefined : ts.createSourceFile(f, t, lv, true); },
    getDefaultLibFileName: (o) => libDir + ts.getDefaultLibFileName(o),
    getDefaultLibLocation: () => libDir.slice(0, -1),
    writeFile: () => {},
    getCurrentDirectory: () => root,
    getDirectories: (d) => [...allDirs].filter((x) => path.dirname(x) === d && x !== d).map((x) => path.basename(x)),
    directoryExists: (d) => allDirs.has(d.replace(/\/$/, "")),
    getCanonicalFileName: (f) => f,
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => "\n",
    fileExists: (f) => mem.has(f),
    readFile: (f) => mem.get(f),
    realpath: (f) => f,
  };
}
const refreshDirs = () => { for (const f of mem.keys()) for (let d = path.dirname(f); d !== "/"; d = path.dirname(d)) allDirs.add(d); };

let program;
for (let round = 0; round < 6; round++) {
  refreshDirs();
  program = ts.createProgram({ rootNames, options, host: host() });
  const missing = new Set();
  for (const d of program.getSemanticDiagnostics().concat(program.getSyntacticDiagnostics())) {
    if (d.code !== 2307 && d.code !== 7016) continue;
    const m = /'([^']+)'/.exec(ts.flattenDiagnosticMessageText(d.messageText, "\n"));
    if (!m || m[1].startsWith(".") || m[1].startsWith("node:")) continue;
    const s = m[1].split("/"); const name = s[0].startsWith("@") ? s.slice(0, 2).join("/") : s[0];
    if (!loadedPkgs.has(name)) missing.add(name);
    const at = name.startsWith("@") ? name.slice(1).replace("/", "__") : name;
    if (!loadedPkgs.has(`@types/${at}`)) missing.add(`@types/${at}`);
  }
  if (!missing.size) break;
  console.error(`round ${round}: fetching ${[...missing].join(", ")}`);
  await Promise.all([...missing].map(loadPkg));
}
const diags = ts.getPreEmitDiagnostics(program);
const fmtHost = { getCanonicalFileName: (f) => f, getCurrentDirectory: () => root, getNewLine: () => "\n" };
console.log(ts.formatDiagnostics(diags, fmtHost).replaceAll(root + "/", ""));
console.log(`typescript ${TSV} · ${rootNames.length} files · ${diags.length} error(s)`);
process.exitCode = diags.length ? 1 : 0;
