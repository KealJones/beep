import { test } from "node:test";
import assert from "node:assert/strict";
import { previewTarget } from "../src/preview.ts";

test("a preview resolves the files' own links like a site rooted at the folder, and leaves other sites alone", () => {
  const root = "/repos/kiln-and-co";
  const page = `${root}/index.html`;
  assert.equal(previewTarget(page, "cart.html", root), `${root}/cart.html`);
  assert.equal(previewTarget(page, "/logo.svg?v=2", root), `${root}/logo.svg`);
  assert.equal(previewTarget(`${root}/blog/post.html`, "../styles.css", root), `${root}/styles.css`);
  assert.equal(previewTarget(page, "blog/", root), `${root}/blog/index.html`);
  for (const away of ["https://buy.stripe.com/x", "//cdn.example.com/a.js", "#top", "mailto:hello@kilnandco.studio", "data:image/png;base64,AA", "", null]) assert.equal(previewTarget(page, away, root), undefined, String(away));
});
