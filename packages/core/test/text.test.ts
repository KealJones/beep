import assert from "node:assert/strict";
import test from "node:test";
import { clipTokens, contentWords, estimateTokens, wordsOf } from "../src/text.ts";

const stems = (words: string[]) => new Set(words.map((w) => contentWords(w, "porter")[0]));

test("porter conflates the inflections the suffix stripper split", () => {
  assert.notEqual(contentWords("wedding")[0], contentWords("weddings")[0]);
  for (const group of [["wedding", "weddings", "wedded"], ["party", "parties"], ["plan", "plans", "planned", "planning"], ["box", "boxes"]]) {
    assert.equal(stems(group).size, 1, group.join(", "));
  }
});

test("porter keeps stopwords out and numbers whole", () => {
  assert.deepEqual(contentWords("the 4096 tokens I was using", "porter"), ["4096", "token", "us"]);
});

test("words in any script are found, accents fold, and ASCII text splits as it always did", () => {
  assert.deepEqual(contentWords("München mañana, naïve café"), ["munchen", "manana", "naive", "cafe"]);
  assert.deepEqual(contentWords("Как меня зовут?"), ["как", "меня", "зовут"]);
  assert.ok(contentWords("मेरी बिल्ली").includes("बिल्ली"), "vowel signs stay inside the word");
  // Unspaced scripts: a one-character word is found whatever stands next to it.
  for (const [asked, said, word] of [["私の猫の名前は何ですか", "猫を飼っています", "猫"], ["แมวของฉันชื่ออะไร", "ฉันเลี้ยงแมว", "แมว"], ["我的猫叫什么名字", "它的名字是咪咪", "名字"]] as const) {
    assert.ok(contentWords(asked).includes(word), asked);
    assert.ok(contentWords(said).includes(word), said);
  }
  const code = "It's 3.5x: foo_bar-baz (v2)!\n\"Quoted\" 4,096";
  assert.deepEqual(wordsOf(code), code.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean));
  assert.deepEqual(wordsOf("don’t – m² “x”"), ["don", "t", "m", "x"], "typographic marks only separate");
});

test("token estimates: English unchanged, curly quotes and dashes cost nothing extra, other scripts counted near their real size", () => {
  const plain = 'He said "wait" - it\'s fine. '.repeat(50);
  assert.equal(estimateTokens(plain), Math.ceil(plain.length / 3.5));
  const curly = plain.replace(/"wait"/g, "“wait”").replace(/'/g, "’").replace(/ - /g, " – ");
  assert.equal(estimateTokens(curly), estimateTokens(plain));
  assert.equal(estimateTokens("私の猫の名前は何ですか"), 11);
  assert.equal(estimateTokens("привет"), 3);
  for (const text of ["私の猫".repeat(500), plain, `${plain}${"猫".repeat(900)}`]) assert.ok(estimateTokens(clipTokens(text, 200)) <= 200);
  assert.equal(clipTokens(plain, 100), plain.slice(0, 350));
  assert.equal(clipTokens("hello", -1), "");
  assert.equal(clipTokens(`${"a".repeat(6)}😀`, 2), "aaaaaa");
});
