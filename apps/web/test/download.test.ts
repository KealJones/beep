import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { crc32, zip } from "../src/download.ts";

test("crc32 is the standard one", () => {
  assert.equal(crc32(new TextEncoder().encode("123456789")), 0xcbf43926);
});

test("the zip opens with unzip, every file intact", { skip: !fs.existsSync("/usr/bin/unzip") && "no unzip here" }, () => {
  const enc = new TextEncoder();
  const files = [
    { path: "kiln-and-co/index.html", bytes: enc.encode("<h1>Kiln & Co</h1>\n") },
    { path: "kiln-and-co/photos/mug.svg", bytes: enc.encode("<svg/>") },
    { path: "kiln-and-co/notes ünicode.txt", bytes: new Uint8Array([0, 255, 10]) },
  ];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zip-"));
  const file = path.join(dir, "out.zip");
  fs.writeFileSync(file, zip(files));
  assert.match(execFileSync("unzip", ["-t", file], { encoding: "utf8" }), /No errors detected/);
  execFileSync("unzip", ["-q", file, "-d", dir]);
  for (const f of files) assert.deepEqual(new Uint8Array(fs.readFileSync(path.join(dir, f.path))), f.bytes, f.path);
  fs.rmSync(dir, { recursive: true });
});
