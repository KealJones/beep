import assert from "node:assert/strict";
import { test } from "node:test";
import { compose, takeApart, tidy } from "../src/quote.ts";

test("quotes and notes make one message, and come apart again", () => {
  const parts = [{ quote: "First line\n\nsecond", note: "why?" }, { quote: "- a list item", note: "" }, { quote: "last", note: "two\n\nparagraphs" }];
  const message = compose(parts, "");
  assert.equal(message, "> First line\n>\n> second\n\nwhy?\n\n> - a list item\n\n> last\n\ntwo\n\nparagraphs");
  assert.deepEqual(takeApart(message), { parts, rest: "" });
  assert.equal(compose([], " just text "), "just text");
  for (const typed of [">5 of these is too many", "> $ ls\n```\n> more\n```\n\n\nwhy?"]) assert.deepEqual(takeApart(typed), { parts: [], rest: typed });
  assert.deepEqual(takeApart("text first\n> my own quote"), { parts: [], rest: "text first\n> my own quote" });
});

test("a selection is tidied, and a very long one is cut without splitting an emoji", () => {
  assert.equal(tidy("\n a  \n\n\n\nb \n"), "a\n\nb");
  const long = tidy(`${"x".repeat(1499)}😀 more`);
  assert.equal(long, `${"x".repeat(1499)}…`);
});
