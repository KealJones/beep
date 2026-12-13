// package_info's gate with the real embedder (potion-base-8M, the profiles' own): which messages get a registry
// lookup before the model sees them. Hand-written messages, the same set STALE_MARGIN was picked on, so this guards
// the behavior rather than measuring it. Skipped when the model files aren't fetched (evals/scripts/fetch-embedders.sh).
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { FileIndex, packagesToCheck, projectOf, PROFILES } from "@beep/core";
import { embedderFor, MODELS } from "../src/embedder.ts";

const have = existsSync(join(MODELS, "potion-base-8M", "model.safetensors"));
const deps = ["@minishlab/model2vec", "vite", "typescript", "react", "isomorphic-git", "just-bash", "kokoro-js", "esbuild", "@types/node", "webpack"];
const project = projectOf(new FileIndex([{ path: "/repos/a/package.json", text: JSON.stringify({ dependencies: Object.fromEntries(deps.map((d) => [d, "^1.0.0"])) }) }]));

const stale: [string, string][] = [
  ["whats the latest model2vec", "model2vec"],
  ["is there a new version of vite out", "vite"],
  ["should i upgrade typescript", "typescript"],
  ["yo did react ship anything new lately", "react"],
  ["what changed in the newest isomorphic-git", "isomorphic-git"],
  ["are we behind on just-bash", "just-bash"],
  ["bump kokoro-js to latest", "kokoro-js"],
  ["whats new in esbuild", "esbuild"],
  ["is our typescript version old", "typescript"],
  ["any updates for vite since we last touched it", "vite"],
  ["what version of react is current", "react"],
  ["check if there's a newer @types/node", "@types/node"],
  ["upgrade vite pls", "vite"],
  ["how far behind is our isomorphic-git", "isomorphic-git"],
  ["did typescript 7 come out yet", "typescript"],
  ["is vite 8 out", "vite"],
  ["whats the newest version of typescript", "typescript"],
  ["can we update react to the latest", "react"],
  ["what's in the react changelog for the new release", "react"],
  ["fuck is our vite version ancient or what", "vite"],
];
const notStale = [
  "how do i use model2vec to embed a sentence",
  "vite keeps crashing on startup",
  "write a react component for the sidebar",
  "why is typescript complaining about this type",
  "isomorphic-git clone fails with a cors error",
  "use just-bash to run the script",
  "kokoro-js voice sounds weird",
  "explain how esbuild bundles things",
  "remove react from the web app",
  "add a test for the vite config",
  "what does strict mode do in typescript",
  "lol react is so annoying",
  "can you look at the vite config",
  "set up vite for the new project",
  "rename the react hook to useThing",
  "typescript is the best language change my mind",
  "is vite faster than webpack",
  "how big is the typescript bundle",
  "the new version of our app uses vite",
  // About staleness, but names nothing the project uses.
  "what's the latest version of svelte",
];
// Known false alarm: "the latest on" a bug reads like "the latest" release. It costs one lookup and a few lines.
const falseAlarms = ["what's the latest on the react bug we hit"];

test("the gate looks up a dependency when the message asks about its versions, and not otherwise", { skip: !have && "potion-base-8M not fetched" }, () => {
  const embed = embedderFor(PROFILES.claude);
  for (const [message, name] of stale) assert.deepEqual(packagesToCheck(message, project, embed), [name], message);
  for (const message of notStale) assert.deepEqual(packagesToCheck(message, project, embed), [], message);
  for (const message of falseAlarms) assert.equal(packagesToCheck(message, project, embed).length, 1, message);
});
