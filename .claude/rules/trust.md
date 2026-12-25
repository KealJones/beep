---
paths:
  - "apps/web/src/{permissions,tools,gitops,workspace,markdown,preview,runner,esm,nodefs}.ts"
  - "apps/web/src/{gitcli,ghcli}.js"
  - "apps/web/src/toolchain/**"
  - "apps/web/relay/**"
  - "packages/core/src/{hooks,lookback,notes}.ts"
  - ".github/**"
  - "scripts/publish-pages.sh"
---

# Code that decides what's allowed

Web pages, repos and replies can carry instructions meant for the model, so treat anything it runs or saves as hostile. Finish with the `fable-review` agent.

- Check the thing that happens, where it happens: the address a request really goes to, the commit really pushed, the file really opened. Not the name it was given earlier.
- List what's allowed instead of what isn't, and decode or normalize before checking. Encoded, relative and linked forms have each got past a check here.
- Anything that posts, pushes or deletes as the user asks first. An ask must never be answered by typing meant for something else.
- What's saved as the user's words must be the user's words, with their "never" and "if" still attached.
- A cap on money is taken before the call and settled after, in one statement, so requests sent at once can't share it. The demo worker faces the whole internet.
- In workflows: installs and builds run in a job that can't write. Inputs go through `env`, never into the script's text. Third-party actions that can write are avoided.
- Keep ordinary use working too: each guard needs a test of what it refuses and one of the normal case beside it.

A worker under `relay/` is deployed by hand. Say so when a change needs it, and check the live one afterwards.
