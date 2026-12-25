---
paths:
  - "apps/web/src/{vault,settings,github,store,files,outbox,threads,remembered}.ts"
  - "apps/web/src/{main,startup,state,sync,chat,demo,telemetry}.ts"
  - "apps/web/src/ui/{composer,settings,data,github,demo}.ts"
  - "packages/core/src/{log,loops}.ts"
  - "apps/cli/src/{chat,proxy,fetch}.ts"
---

# Keys, sign-ins and saved chats

This is people's only copy of their chat, and keys that cost money. Finish with the `fable-review` agent.

**Saving**
- Ask of every `await` in a save: what's lost or doubled if the page reloads here, if storage is full, or if a second tab saves now? Two tabs are normal. So is an old build still open in one.
- Read, merge and write in one IndexedDB transaction, and count it saved when the transaction completes, not the request.
- If something can't be read, never write over it, and keep saying so on screen.
- Something new that remembers the chat goes in `chatParts`, or Export, Import and Delete everything will miss it.
- Send a message once. After a reload it goes back in the box; it isn't sent again, since its tools may have run.

**Keys**
- A key goes only to the service it's for, in memory or sealed (vault.ts), never in the chat, a log, an error report, an export or the synced repo.
- Test what happens when a key changes late, the vault opens late or not at all, and a token refreshes in two tabs at once.
- Pull-request previews share the live site's storage. Code there must not change stored data in a way the live version can't read.

**Prove it** with a test that fails without the change: in `apps/web/e2e/smoke.mjs` for anything with a reload, two tabs or an approval.
