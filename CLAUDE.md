# Beep

An endless chat that never compacts: each turn's context (the packet) is rebuilt from an append-only log. Read `docs/architecture.md` first, and `docs/decisions.md` before changing something that looks odd: it may be on purpose. Record new decisions there, newest first.

- `packages/core`: the packet, topics, registers, offers. No DOM, one dependency. The web app, the CLI and the evals all run this code.
- `apps/web`: the chat (plain TypeScript and Vite, no framework), `relay/` (Cloudflare Workers, deployed by hand), `e2e/` (the page in a real browser).
  - In `src/`: `state.ts` keeps and saves everything the page holds, `sync.ts` saves it to GitHub, `ui/` has a file per part of the page, and `main.ts` starts it all. `state.ts` may import only `ui/dom.ts` from `ui/`, nothing imports `main.ts`, and `ui/` files import each other, so code that runs while a `ui/` file loads must not use another one (`ui/dom.ts` and `ui/attachments.ts` are safe).
- `apps/cli`: `beep`, the terminal chat and the Claude Code proxy.
- `evals`: benchmarks. Anything that calls a model costs money; ask first.

Before a pull request: `npm run typecheck`, `npm test`, and for the web app `npm run build -w @beep/web && npm run e2e`. A change to the packet builder also needs `eval recall` (evals/README.md); the Recall workflow posts the difference.

- The log is people's only copy of their chat. Changes to `packages/core/src/log.ts` or to how it's saved need a close review and a test.
- Settings are declared once, in `apps/web/src/settings.ts`.
- A `shortcut:` comment marks a known limit and when to lift it.
