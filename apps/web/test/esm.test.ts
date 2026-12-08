import assert from "node:assert/strict";
import { test } from "node:test";
import { cdnUrl, pinnedVersion, rewriteBareImports, splitSpecifier } from "../src/esm.ts";

const deps = { lodash: "^4.17.21", "@scope/tool": "~2.0.1" };

test("splitSpecifier handles plain, scoped and subpath imports", () => {
  assert.deepEqual(splitSpecifier("lodash"), { name: "lodash", sub: "" });
  assert.deepEqual(splitSpecifier("lodash/fp"), { name: "lodash", sub: "fp" });
  assert.deepEqual(splitSpecifier("@scope/tool/x/y"), { name: "@scope/tool", sub: "x/y" });
});

test("pinnedVersion strips range markers only", () => {
  assert.equal(pinnedVersion("^1.2.3"), "1.2.3");
  assert.equal(pinnedVersion("~2.0.1"), "2.0.1");
  assert.equal(pinnedVersion("latest"), "latest");
});

test("cdnUrl builds a versioned esm.sh URL", () => {
  assert.equal(cdnUrl("lodash", "^4.17.21"), "https://esm.sh/lodash@4.17.21");
  assert.equal(cdnUrl("@scope/tool", "~2.0.1"), "https://esm.sh/@scope/tool@2.0.1");
});

test("rewriteBareImports covers static, side-effect, dynamic and subpath forms", () => {
  const code = `import _ from "lodash";\nimport "lodash/fp";\nconst t = await import('@scope/tool/x');\nexport { a } from "lodash";`;
  const out = rewriteBareImports(code, deps);
  assert.equal(out, `import _ from "https://esm.sh/lodash@4.17.21";\nimport "https://esm.sh/lodash@4.17.21/fp";\nconst t = await import('https://esm.sh/@scope/tool@2.0.1/x');\nexport { a } from "https://esm.sh/lodash@4.17.21";`);
});

test("rewriteBareImports leaves relative, absolute, node: and unlisted specifiers alone", () => {
  const code = `import a from "./a.js";\nimport b from "/x.js";\nimport c from "https://example.com/c.js";\nimport fs from "node:fs";\nimport z from "zod";`;
  assert.equal(rewriteBareImports(code, deps), code);
});
