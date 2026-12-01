// What the parity check runs: each command on each repo at a fixed commit, in real Node and in the browser shell.
// `kind` says how the two outputs are compared (see compare.mjs):
//   exit   exit codes only
//   tsc    exit code and the set of diagnostics (file(line,col): error TSxxxx)
//   test   exit code, pass/fail counts and the names of failing tests
//   files  exit code and the files the command wrote under `out` (names with hashes blanked, sizes)
//   git    exit code and the output, with commit hashes and dates blanked
// `setup` runs first (both sides, through the same shell), `after` lists output folders to look at.

export const REPOS = [
  {
    name: "beep",
    repo: "KealJones/beep",
    sha: "bf99596012974c35ec79963ae0672cab12109ef0",
    cases: [
      { id: "npm ci", cmd: "npm ci", kind: "exit" },
      { id: "git status/diff/commit/log", kind: "git", cmd: "echo '<!-- parity -->' >> README.md && git status --short && git diff --stat && git add README.md && git commit -q -m 'parity check' && git log --oneline -2 --format=%s && git status --short" },
      { id: "tsc -p .", cmd: "npx tsc -p .", kind: "tsc" },
      { id: "tsc --noEmit (broken file)", cmd: "printf 'const n: number = \"x\";\\nexport {};\\n' > packages/core/src/zz-parity.ts && npx tsc --noEmit -p .; r=$?; rm packages/core/src/zz-parity.ts; exit $r", kind: "tsc" },
      { id: "tsc -b", cmd: "npx tsc -b", kind: "tsc" },
      { id: "npm test", cmd: "npm test", kind: "test" },
      { id: "npm run build -w @beep/web", cmd: "npm run build -w @beep/web", kind: "files", out: "apps/web/dist" },
      { id: "npx esbuild (bundle)", cmd: "npx esbuild apps/web/src/calc.ts --bundle --format=esm --minify --outfile=out-esbuild/calc.js", kind: "files", out: "out-esbuild" },
    ],
  },
  {
    name: "squiggle",
    repo: "KealJones/squiggle",
    sha: "b7619efbd0a4f39145f1d3953327b0d82cd057e3",
    cases: [
      { id: "npm ci", cmd: "npm ci", kind: "exit" },
      { id: "git status/diff/commit/log", kind: "git", cmd: "echo '<!-- parity -->' >> README.md && git status --short && git diff --stat && git add README.md && git commit -q -m 'parity check' && git log --oneline -2 --format=%s && git status --short" },
      { id: "npm test", cmd: "npm test", kind: "test" },
      { id: "tsc --checkJs (typescript via npx -p)", cmd: "npx -p typescript@5.9.3 tsc --noEmit --allowJs --checkJs --skipLibCheck --target es2022 --module nodenext --moduleResolution nodenext --lib es2023,dom app/src/find.js app/src/calc.js scripts/vendor.mjs", kind: "tsc" },
      { id: "npm run vendor (esbuild API)", cmd: "rm -rf app/vendor && npm run vendor", kind: "files", out: "app/vendor" },
      { id: "npx eslint", cmd: "npx eslint app/src/calc.js", kind: "exit" },
    ],
  },
  {
    name: "tilde",
    repo: "KealJones/tilde",
    sha: "7e9a79e08b4a133603a5d2688f5f814e20b5f548",
    cases: [
      { id: "npm ci", cmd: "npm ci", kind: "exit" },
      { id: "git status/diff/commit/log", kind: "git", cmd: "echo '<!-- parity -->' >> README.md && git status --short && git diff --stat && git add README.md && git commit -q -m 'parity check' && git log --oneline -2 --format=%s && git status --short" },
      { id: "npm test", cmd: "npm test", kind: "test" },
      { id: "tsc --checkJs (typescript via npx -p)", cmd: "npx -p typescript@5.9.3 tsc --noEmit --allowJs --checkJs --skipLibCheck --target es2022 --module esnext --moduleResolution bundler --lib es2023,dom src/cache.js src/quant.js src/tokenizer.js", kind: "tsc" },
    ],
  },
];

/** A small Vite + Vitest + TypeScript app (fixtures/vite-app), for what none of the three repos use. */
export const FIXTURE = {
  name: "vite-app",
  cases: [
    { id: "npm ci", cmd: "npm ci", kind: "exit" },
    { id: "tsc --noEmit", cmd: "npx tsc --noEmit", kind: "tsc" },
    { id: "npx vitest run", cmd: "npx vitest run", kind: "test" },
    { id: "npm run build (vite)", cmd: "npm run build", kind: "files", out: "dist" },
    { id: "npx esbuild (bundle)", cmd: "npx esbuild src/main.ts --bundle --format=esm --outfile=out-esbuild/main.js", kind: "files", out: "out-esbuild" },
  ],
};
