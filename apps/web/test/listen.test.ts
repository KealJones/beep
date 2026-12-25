import assert from "node:assert/strict";
import { test } from "node:test";

// A stand-in for Safari's recognizer: each instance is one browser session that the test ends at will.
const sessions: FakeRec[] = [];
class FakeRec {
  lang = "";
  continuous = false;
  interimResults = false;
  onresult: ((e: unknown) => void) | null = null;
  onerror: ((e: unknown) => void) | null = null;
  onend: (() => void) | null = null;
  constructor() {
    sessions.push(this);
  }
  start() {}
  stop() {
    this.onend?.();
  }
  abort() {
    this.onend?.();
  }
  say(...results: [string, boolean][]) {
    this.onresult?.({ results: results.map(([t, isFinal]) => Object.assign([{ transcript: t }], { isFinal })) });
  }
}
(globalThis as { SpeechRecognition?: unknown }).SpeechRecognition = FakeRec;
const { dictate, listen, pauseMs, startCall } = await import("../src/voice.ts");
const tick = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("dictation keeps going when Safari ends its own session mid-sentence, and keeps what it heard", async () => {
  const seen: string[] = [];
  let ended = false;
  const stop = dictate((t) => seen.push(t), () => (ended = true));
  sessions.at(-1)!.say(["I'm going to Goodwill", true], ["dropping off", false]);
  sessions.at(-1)!.stop(); // Safari gives up on its own
  await new Promise((r) => setTimeout(r, 300));
  assert.ok(!ended, "still listening");
  sessions.at(-1)!.say(["some old clothes", false]);
  assert.equal(seen.at(-1), "I'm going to Goodwill dropping off some old clothes");
  stop();
  assert.ok(ended);
});

test("a call sends after a short pause, scaled by the setting, whatever the last word was", () => {
  assert.equal(pauseMs(), 1200);
  assert.equal(pauseMs(1.6), 1920);
  assert.equal(pauseMs(0.6), 720);
});

test("a call keeps listening after a turn goes: more words come through whole, rewording and late results don't", async () => {
  const shown: string[] = [];
  const call = new AbortController();
  const heard = listen(call.signal, (t) => shown.push(t), 0.01);
  const rec = sessions.at(-1)!;
  rec.say(["Can you check the weather", true]);
  assert.equal(await heard.pause(), "Can you check the weather");
  let more = false;
  void heard.more().then(() => (more = true));
  rec.say(["can you check the weather", true]); // the recognizer tidying up what it already heard
  await tick(30);
  assert.ok(!more);
  rec.say(["can you check the weather", true], ["in Phoenix tomorrow", false]);
  await tick(0);
  assert.ok(more);
  assert.equal(await heard.pause(), "can you check the weather in Phoenix tomorrow");
  heard.stop();
  rec.say(["can you check the weather in Phoenix tomorrow", true]); // Safari's last word after stop
  assert.deepEqual(shown, ["Can you check the weather", "can you check the weather in Phoenix tomorrow"]);
  call.abort();
});

test("hanging up while the mic prompt is open turns the mic off when it comes, and the page hears nothing more", async () => {
  const g = globalThis as Record<string, unknown>;
  let analysers = 0;
  g.AudioContext = class { resume = async () => {}; close = async () => {}; createAnalyser = () => (analysers++, { fftSize: 0 }); createMediaStreamSource = () => ({ connect() {} }); };
  g.SpeechSynthesisUtterance = class {};
  g.speechSynthesis = { speak() {}, cancel() {} };
  const Sounds = await import("../src/sounds.ts");
  Sounds.setLevel(() => 0);
  let settle!: { resolve: (mic: unknown) => void; reject: (err: Error) => void };
  Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: { getUserMedia: () => new Promise((resolve, reject) => (settle = { resolve, reject })) } });
  let stopped = 0;
  const mic = { getTracks: () => [{ stop: () => stopped++ }] };
  const states: string[] = [];
  const call = () =>
    startCall({ voice: () => "builtin", speed: () => 1, pause: () => 1, finish: () => "raw", ask: async () => null, interrupted() {}, spoken() {}, heard() {}, state: (s, note) => states.push(note ?? s) });

  let hangUp = call();
  hangUp();
  settle.resolve(mic);
  await tick(0);
  assert.deepEqual([stopped, analysers, states], [1, 0, ["loading"]]);

  hangUp = call();
  hangUp();
  settle.reject(new Error("dismissed"));
  await tick(0);
  assert.deepEqual(states, ["loading", "loading"]);

  // A call that isn't hung up early still starts, and lets go of the mic at the end.
  hangUp = call();
  settle.resolve(mic);
  await tick(0);
  assert.deepEqual([stopped, states.at(-1)], [1, "listening"]);
  hangUp();
  await tick(0);
  assert.deepEqual([stopped, states.length], [2, 4]);
});
