import assert from "node:assert/strict";
import { test } from "node:test";
import { renderMarkdown } from "../src/markdown.ts";

test("renders the everyday markdown a reply uses", () => {
  const html = renderMarkdown("**bold** and `code`\n\n- one\n- two\n\n```\nlet x = 1;\n```\n\n> quoted");
  assert.match(html, /<strong>bold<\/strong>/);
  assert.match(html, /<code>code<\/code>/);
  assert.match(html, /<ul>\s*<li>one<\/li>\s*<li>two<\/li>\s*<\/ul>/);
  assert.match(html, /<pre><code>let x = 1;\n<\/code><\/pre>/);
  assert.match(html, /<blockquote>/);
});

test("single newlines stay line breaks", () => {
  assert.match(renderMarkdown("line one\nline two"), /line one<br>\s*line two/);
});

test("links open in a new tab, bare URLs included", () => {
  const html = renderMarkdown("[PR](https://github.com/KealJones/beep/pull/18) and https://example.com");
  assert.match(html, /<a href="https:\/\/github.com\/KealJones\/beep\/pull\/18" target="_blank" rel="noopener noreferrer">PR<\/a>/);
  assert.match(html, /<a href="https:\/\/example.com" target="_blank" rel="noopener noreferrer">https:\/\/example.com<\/a>/);
});

test("nothing in a message can inject markup", () => {
  const html = renderMarkdown('<img src=x onerror="alert(1)"> <script>alert(1)</script>');
  assert.doesNotMatch(html, /<img|<script/);
  assert.match(html, /&lt;script&gt;/);
});

test("dangerous links and images don't come through", () => {
  const html = renderMarkdown("[click](javascript:alert(1)) ![pixel](https://tracker.example/p.gif)");
  assert.doesNotMatch(html, /href="javascript:/);
  assert.doesNotMatch(html, /<img/);
});

test("an image shows only from a data: URI, and never fetches a URL", () => {
  const svg = "data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciLz4=";
  assert.match(renderMarkdown(`![logo](${svg})`), new RegExp(`<img src="${svg.replace(/[+/]/g, "\\$&")}" alt="logo">`));
  for (const src of ["https://evil.example/x.png?leak=1", "data:text/html;base64,PHNjcmlwdD4=", "javascript:alert(1)"]) {
    const html = renderMarkdown(`![alt text](${src})`);
    assert.doesNotMatch(html, /<img/, src);
    assert.match(html, /alt text/);
  }
});

test("links go only to http, https, mailto or a relative address", () => {
  for (const to of ["http://a.example/x", "https://a.example/x", "HTTPS://a.example/x", "mailto:hi@a.example", "docs/a.md", "../a.md:12", "/a", "#top", "?q=a:b"]) assert.match(renderMarkdown(`[go](${to})`), /<a href="[^"]+" target="_blank"/, to);
  for (const to of ["blob:https://kealjones.com/1-2", "BLOB:https://kealjones.com/1-2", "filesystem:https://kealjones.com/temporary/x.html", "ftp://a.example/x", "intent://x", "data:image/png;base64,AA==", "&#1;blob:x", "<bl&#9;ob:x>", "b&#108;ob:x"])
    assert.doesNotMatch(renderMarkdown(`[go](${to})`), /href="(?!https?:)\s*[a-z]+:/i, to);
});
