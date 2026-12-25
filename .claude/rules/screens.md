---
paths:
  - "apps/web/index.html"
  - "apps/web/src/*.css"
  - "apps/web/src/main.ts"
  - "apps/web/src/settings*.ts"
  - "apps/web/src/ui/**"
---

# What people see

- Look at it: `npm run build -w @beep/web && npm run shots`, then open the pictures of every screen you touched, on a computer and a phone, light and dark, closely enough to see a 4-pixel slip. A new screen or panel goes in `tour()` (`apps/web/e2e/page.mjs`), which also gets it scanned for accessibility.
- Ask what this does to the whole screen, not only to the new part. A settings section shows about four rows without scrolling; past that, put the rarer ones under Advanced or regroup. If a screen has got worse, say so and offer the simpler version, in its own pull request when it's more than a tweak.
- One line of help at most. If it needs a paragraph, use "Learn more", or make it need less explaining.
- Say what happened and what to do next, in everyday words. Say nothing when the screen already shows it.
- Everything works from the keyboard, shows its focus and has a name. Never move someone's focus while they type. Text fields are 16px or an iPhone zooms in; anything tapped is 44px on a touch screen; color is never the only sign.
- Try the empty state, a very long chat, an error, no connection, and a narrow computer window.
- The scan finds about a third of accessibility problems. It can't tell whether something makes sense, so read the screen as someone new to it.
