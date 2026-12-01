# Parity: real Node vs the browser shell

Each command on each repo at a fixed commit (test/parity/cases.mjs), run with real node/npm/npx after a real `npm ci`
(real.mjs, v22.23.5, npm 10.9.9) and in Beep's browser shell with no node_modules (browser.mjs,
Google Chrome for Testing 153.0.8010.12). "same" means the same exit code and, by kind: the same tsc diagnostics (file, line, column,
code), the same test counts and failing names, the same output files and sizes, or the same output.

| Repo | Command | Real Node | Browser shell | |
| --- | --- | --- | --- | --- |
| beep @ bf99596 | `npm ci` | exit 0 | not run | not run |
| beep @ bf99596 | `git status/diff/commit/log` | exit 0 | not run | not run |
| beep @ bf99596 | `tsc -p .` | exit 0, no diagnostics | exit 0, no diagnostics | same |
| beep @ bf99596 | `tsc --noEmit (broken file)` | exit 2, 1 diagnostic (TS2322) | exit 2, 1 diagnostic (TS2322) | same |
| beep @ bf99596 | `tsc -b` | exit 0, no diagnostics | exit 0, no diagnostics | same |
| beep @ bf99596 | `npm test` | exit 0, 243 tests, 242 pass, 1 skipped | exit 0, 243 tests, 242 pass, 1 skipped | same |
| beep @ bf99596 | `npm run build -w @beep/web` | exit 0, 10 files | not run | not run |
| beep @ bf99596 | `npx esbuild (bundle)` | exit 0, 1 files | exit 0, 1 files | same |
| squiggle @ b7619ef | `npm ci` | exit 0 | not run | not run |
| squiggle @ b7619ef | `git status/diff/commit/log` | exit 0 | not run | not run |
| squiggle @ b7619ef | `npm test` | exit 0, 427 tests, 427 pass | exit 0, 427 tests, 427 pass | same |
| squiggle @ b7619ef | `tsc --checkJs (typescript via npx -p)` | exit 2, 4 diagnostics (TS2339, TS2307) | exit 2, 4 diagnostics (TS2339, TS2307) | same |
| squiggle @ b7619ef | `npm run vendor (esbuild API)` | exit 0, 4 files | not run | not run |
| squiggle @ b7619ef | `npx esbuild (lockfile version + packages)` | exit 0, 1 files | exit 0, 1 files | same |
| squiggle @ b7619ef | `npx prettier --check (not in the project)` | exit 1, 1 line of stdout | exit 1, 1 line of stdout | same |
| squiggle @ b7619ef | `npx prettier (format)` | exit 0, 96 lines of stdout | exit 0, 96 lines of stdout | same |
| squiggle @ b7619ef | `npx eslint` | exit 0, 0 lines of stdout | exit 0, 0 lines of stdout | same |
| squiggle @ b7619ef | `npx eslint (problems)` | exit 1, 1 line of stdout | exit 1, 1 line of stdout | same |
| tilde @ 7e9a79e | `npm ci` | exit 0 | not run | not run |
| tilde @ 7e9a79e | `git status/diff/commit/log` | exit 0 | not run | not run |
| tilde @ 7e9a79e | `npm test` | exit 0, 25 tests, 23 pass, 2 skipped | exit 0, 25 tests, 23 pass, 2 skipped | same |
| tilde @ 7e9a79e | `tsc --checkJs (typescript via npx -p)` | exit 2, 14 diagnostics (TS2741, TS2339) | exit 2, 14 diagnostics (TS2741, TS2339) | same |
| vite-app (fixture) | `npm ci` | exit 0 | not run | not run |
| vite-app (fixture) | `tsc --noEmit` | exit 0, no diagnostics | exit 0, no diagnostics | same |
| vite-app (fixture) | `npx vitest run` | exit 1, NaN tests, NaN pass | not run | not run |
| vite-app (fixture) | `npm run build (vite)` | exit 0, 4 files | not run | not run |
| vite-app (fixture) | `npx esbuild (bundle)` | exit 0, 2 files | exit 0, 2 files | same |
| vite-app (fixture) | `npx rollup (wasm build)` | exit 0, 1 files | exit 0, 1 files | same |
