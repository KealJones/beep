import assert from "node:assert/strict";
import { test } from "node:test";
import { changelogSection, nextVersion } from "../../scripts/release.ts";

test("each release bumps the patch, unless package.json asks for more", () => {
  assert.deepEqual(nextVersion(["v0.1.0"], "0.2.0"), { version: "0.2.0", previous: "v0.1.0" });
  assert.deepEqual(nextVersion(["v0.1.0", "v0.2.0", "v0.2.1"], "0.2.0"), { version: "0.2.2", previous: "v0.2.1" });
  assert.deepEqual(nextVersion(["v0.2.9", "v0.2.10", "data-longmemeval-s"], "0.2.0"), { version: "0.2.11", previous: "v0.2.10" });
  assert.deepEqual(nextVersion([], "0.0.0"), { version: "0.0.1", previous: "" });
});

test("release notes come from the version's CHANGELOG section", () => {
  const log = "# Changelog\n\nintro\n\n## 0.2.0 (December 8, 2026)\n\nThe launch.\n\n- one\n\n## 0.1.0 (December 5, 2026)\n\nOld.\n";
  assert.equal(changelogSection(log, "0.2.0"), "The launch.\n\n- one");
  assert.equal(changelogSection(log, "0.1.0"), "Old.");
  assert.equal(changelogSection(log, "0.2.1"), "");
});
