# Front ends

Each app is a thin face on [`@beep/core`](../packages/core). No app holds logic another app would need; that goes in the core. One exception for now: the CLI's chat imports the web chat's turn code (`@beep/web/chat`) rather than a copy, until that code moves into a package (see [decisions](../docs/decisions.md)).

| App | State | Notes |
| --- | --- | --- |
| [`cli`](cli) | started | First, because phase 1 is evals. `beep chat` is a terminal chat that runs the web chat's own turn code (`@beep/web/chat`): same prompt, packet, tools and permission rules. Its tools still behave differently in Node: `curl` returns raw HTML (no DOMParser), `node -e` has no sandbox, local and private network addresses ask first, and a clone's symlinks are plain files. Not there yet: side threads, attachments, voice and GitHub sign-in. |
| [`web`](web) | started | The first real chat screen, live at [kealjones.com/beep](https://kealjones.com/beep/). A web app also covers the Mac and phones. |
| `mac` | maybe | Only if the web app hits a wall. |

A front end with its own toolchain (for example a native Mac app) may live in its own repo and depend on the core instead of sitting here.

## The chat screen, for any front end

- One input box plus history. Nothing else is required.
- Optional sidebar: in play now, projects, open loops. Archived stays hidden behind a toggle.
- Side threads for tangents, never suggested.
- A welcome-back message after a long gap, with one wildcard thread you might have forgotten.
- Short status lines while it works. It never blocks you.

Details in [docs/architecture.md](../docs/architecture.md#chat-screen).
