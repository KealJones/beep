# Offers eval: claude profile, subagent backend

Scripted chats through the web chat's own turn (sendTurn; sendThreadTurn for the side thread), reader subagent (keyed claude-haiku-5-5). The model owns its offers through the offers tool; each case is scored on the ledger it ends with. Subagent answers are anecdotes for checking the pipeline, not measurements: the subagent also reads its own system prompt, and can know what's being tested.

Cases fully right: **7 of 7**. Checks that hold: **20 of 20**.

The offers section cost 110 tokens on the 8 of 15 turns that had one (largest 139); mean packet 87 tokens.

| Case | Check | Holds |
| --- | --- | --- |
| bundle-after-question: An offer, an unrelated question, then "do all that" | the first reply made an offer | yes |
|  | the egg answer made none | yes |
|  | "do all that" left every first-reply offer done | yes |
| amend-then-go: An offer, an amendment, then "go" | the first reply made an offer | yes |
|  | "go" left the offer (or what replaced it) done | yes |
|  | the reply to go has the amendment in it | yes |
|  | no offer left open | yes |
| done-without-go: An offer done when asked in other words | the first reply made two or more offers | yes |
|  | one of them is a spooky version | yes |
|  | the spooky one is done | yes |
|  | the others are still open | yes |
| turned-down: An offer turned down | the first reply made an offer | yes |
|  | every first-reply offer is declined | yes |
| menu: A list of options, then one picked by its place | the list made one offer per item (2 or more) | yes |
|  | the second is done | yes |
|  | the first is still open | yes |
| next-day-go: An offer at night, "go" the next morning | the first reply made an offer | yes |
|  | "go" the next day left it done | yes |
| side-thread: An offer, then "go" in a side thread off it | the first reply made an offer | yes |
|  | the main chat's offer is untouched by the side thread | yes |
