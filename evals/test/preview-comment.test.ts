import assert from "node:assert/strict";
import { test } from "node:test";
import { MARK, previewComment } from "../../scripts/preview-comment.ts";

test("the preview comment shows what looks different, before and after, and links the rest", () => {
  const c = (screen: string, look: string, isNew = false) => ({ file: `${look}-${screen}.png`, screen, look, isNew });
  const text = previewComment([c("chat", "phone-dark"), c("chat", "phone-light"), c("jobs", "desktop-light", true)], "7", "abc");
  assert.ok(text.startsWith(MARK));
  assert.match(text, /3 pictures look different/);
  assert.match(text, /\| chat<br>phone-light \| <img [^>]*pr-7\/shots\/before\/phone-light-chat\.png\?abc"> \| <img [^>]*shots\/phone-light-chat\.png/);
  assert.match(text, /jobs<br>desktop-light \| \(new\)/);
  assert.match(text, /Also different: \[chat, phone-dark\]/);
  assert.match(previewComment(undefined, "7"), /couldn't be taken/);
  assert.match(previewComment([c("chat", "phone-light", true)], "7"), /no pictures to compare with yet/);
  assert.doesNotMatch(previewComment([c("x](http://evil)", "phone-light")], "7"), /evil/);
  assert.match(previewComment([], "7"), /No screen looks different/);
});
