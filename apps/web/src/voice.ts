// Voice calls: the browser's speech recognition listens, Kokoro (a small voice model, run in the browser) speaks,
// and talking over a reply stops it. The pure helpers at the top are what the tests check.

import * as Sounds from "./sounds.ts";
import { loadTilde } from "./tilde.ts";

/** Kokoro voices worth offering, best first; "builtin" is the browser's own voice. */
export const VOICES: Record<string, string> = {
  af_heart: "Heart (US)",
  af_bella: "Bella (US)",
  af_nicole: "Nicole (US, soft)",
  am_michael: "Michael (US)",
  am_fenrir: "Fenrir (US)",
  bf_emma: "Emma (UK)",
  bm_george: "George (UK)",
  builtin: "This device's own voice (no download)",
};

/** Markdown and links read badly out loud. */
export function speakable(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, " (code) ")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/https?:\/\/\S+/g, "a link")
    .replace(/[*_`#>~]/g, "")
    .replace(/^\s*[-•]\s+/gm, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Sentences, so the first one can play while the next is made. Tiny ones join the next; long ones split at commas,
 * semicolons and dashes, since the voice takes only so much in one go.
 */
export function sentences(text: string): string[] {
  const parts = text.split(/(?<=[.!?])\s+|\n+/).map((s) => s.trim()).filter(Boolean).flatMap(clauses);
  const out: string[] = [];
  for (const p of parts) {
    if (out.length && out.at(-1)!.split(" ").length < 4) out[out.length - 1] += ` ${p}`;
    else out.push(p);
  }
  return out;
}

// About 200 characters is ~220 phonemes in plain words, well under Kokoro's 510.
const LONG = 200;
function clauses(s: string): string[] {
  if (s.length <= LONG) return [s];
  const out: string[] = [];
  for (const c of s.split(/(?<=[,;:]|\s[-–—])\s+|(?<=\w[–—])(?=\w)/)) {
    if (out.length && out.at(-1)!.length + c.length < LONG) out[out.length - 1] += ` ${c}`;
    else out.push(c);
  }
  return out;
}

/**
 * Mishearings of words the chat comes back to, heard → meant. Only phrases that can't mean anything else: "get" alone
 * stays "get", and "cocoa" alone stays a drink.
 */
export const VOCAB: Record<string, string> = {
  "get hub": "GitHub",
  "git hub": "GitHub",
  "get commit": "git commit",
  "get rebase": "git rebase",
  "get stash": "git stash",
  "get clone": "git clone",
  "g h": "gh",
  "n p m": "npm",
  "cocoa row": "Kokoro",
  "coco row": "Kokoro",
  "cocoro": "Kokoro",
  "kokoro": "Kokoro",
  "tilda": "Tilde",
  "type script": "TypeScript",
  "java script": "JavaScript",
  "web gpu": "WebGPU",
  "clawed code": "Claude Code",
};

/** "heard → meant" lines (-> and => work too) from Settings. */
export function parseVocab(text: string): Record<string, string> {
  const pairs = text.split("\n").map((line) => line.split(/\s*(?:→|->|=>)\s*/).map((s) => s.trim()));
  return Object.fromEntries(pairs.filter((p) => p.length === 2 && p[0] && p[1]).map(([heard, meant]) => [heard!.toLowerCase().replace(/\s+/g, " "), meant!]));
}

/** Runs `swap(heard, meant)` on each whole heard phrase, ignoring case, in one pass so a fix is never fixed again. */
function swapWords(text: string, vocab: Record<string, string>, swap: (heard: string, meant: string) => string): string {
  const keys = Object.keys(vocab).sort((a, b) => b.length - a.length);
  if (!keys.length) return text;
  const alt = keys.map((k) => k.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/ /g, "\\s+")).join("|");
  return text.replace(new RegExp(`(?<![\\w'])(?:${alt})(?![\\w'])`, "gi"), (m) => {
    const meant = vocab[m.toLowerCase().replace(/\s+/g, " ")];
    return meant === undefined ? m : swap(m, meant);
  });
}

/** Swaps whole heard phrases for what was meant: the clean text shown on screen. */
export const fixWords = (text: string, vocab: Record<string, string>) => swapWords(text, vocab, (_, meant) => meant);

// shortcut: a meant word with a double quote in it won't round-trip through unmarkWords; fine until someone needs one.
const MARK = /"([^"]+)" \(commonly mistranscribed; likely "([^"]+)"\)/g;

/**
 * Keeps what was heard and adds what it likely meant, for the model and the saved history, so a word really said as
 * heard isn't lost: `"get hub" (commonly mistranscribed; likely "GitHub")`.
 */
export const markWords = (text: string, vocab: Record<string, string>) => swapWords(text, vocab, (heard, meant) => `"${heard}" (commonly mistranscribed; likely "${meant}")`);

/** A marked message as it's shown: each hint swapped for the word it points at, like fixWords' text. */
export const unmarkWords = (text: string) => text.replace(MARK, "$2");

/**
 * The note that goes on the user's next message when they talked over a reply. The reply itself stays whole in the
 * history, so "pick up where you left off" has both what was meant and where it stopped. `fraction` is how far into
 * sentence `done` the playback got.
 */
export function interruptNote(parts: string[], done: number, fraction: number): string {
  const words = (parts[done] ?? "").split(" ");
  const partial = words.slice(0, Math.floor(words.length * Math.min(1, Math.max(0, fraction)))).join(" ");
  const heard = [...parts.slice(0, done), partial].filter(Boolean).join(" ").split(" ");
  if (!heard[0]) return "[The user interrupted your last reply before any of it was read aloud. None of it was heard.]";
  const tail = heard.length > 15 ? `…${heard.slice(-15).join(" ")}` : heard.join(" ");
  return `[The user interrupted while your last reply was being read aloud. They heard up to: "${tail}". The rest wasn't heard.]`;
}

// ---- Browser side ----

type Kokoro = {
  generate(text: string, o: { voice: string; speed: number }): Promise<{ audio: Float32Array; sampling_rate: number }>;
  /** Drops speech that's queued but not started. */
  cancel(): void;
};
let kokoro: Promise<Kokoro | null> | undefined;
/** Why Kokoro didn't load, so the page can say why it fell back to the built-in voice. */
export let voiceError = "";

// Tilde (a WebGPU engine built for iPhone Safari) runs Kokoro-82M on the GPU, ~4x faster than real time on an iPhone 16 Pro.
// kokoro-js crashed Safari's GPU there and was slower than real time on WebAssembly.
const GGUF = "https://huggingface.co/ggml-org/Kokoro-82M-GGUF/resolve/main/";
// speed stretches the model's own durations, so a faster voice keeps its pitch.
type TildeKokoro = { speak(phonemes: string, o: { voice: string; speed: number }): Promise<Float32Array> };
type TildeLib = {
  loadKokoro(backbone: string, mmproj: string, o: { onProgress: (p: { loaded: number; total: number }) => void }): Promise<TildeKokoro>;
  trimSilence(pcm: Float32Array): Float32Array;
  SPEECH_RATE: number;
};

/** Loads once per page; the model files stay in the browser's cache after the first time. */
export function loadKokoro(onProgress: (pct: number) => void): Promise<Kokoro | null> {
  return (kokoro ??= (async () => {
    try {
      if (!(navigator as { gpu?: unknown }).gpu) throw new Error("this browser has no WebGPU");
      const [t, { phonemize }] = await Promise.all([loadTilde<TildeLib>(), import("./phonemize.js")]);
      const k = await t.loadKokoro(GGUF + "Kokoro-82M-F32.gguf", GGUF + "mmproj-Kokoro-82M-F16.gguf", {
        onProgress: (p) => onProgress(Math.round((100 * p.loaded) / p.total)),
      });
      // One call takes 510 phonemes. sentences() keeps pieces well under that, but numbers read out run long, so a
      // piece still over it is made in two halves split at a space, not cut off.
      const speak = async (text: string, o: { voice: string; speed: number }): Promise<Float32Array> => {
        const ph = await phonemize(text, o.voice.startsWith("b") ? "b" : "a");
        const after = text.indexOf(" ", text.length / 2);
        const mid = after > 0 ? after : text.lastIndexOf(" ");
        if (ph.length <= 510 || mid <= 0) return k.speak(ph.slice(0, 510), o);
        const a = await speak(text.slice(0, mid), o), b = await speak(text.slice(mid + 1), o);
        const both = new Float32Array(a.length + b.length);
        both.set(a);
        both.set(b, a.length);
        return both;
      };
      // One sentence at a time on the GPU; cancel() bumps the epoch so queued sentences are dropped.
      let tail: Promise<unknown> = Promise.resolve(), epoch = 0;
      return {
        generate(text, o) {
          const mine = epoch;
          const job = tail.then(async () => {
            if (mine !== epoch) throw new Error("cancelled");
            return { audio: t.trimSilence(await speak(text, o)), sampling_rate: t.SPEECH_RATE };
          });
          tail = job.catch(() => {});
          return job;
        },
        cancel: () => void epoch++,
      } satisfies Kokoro;
    } catch (err) {
      voiceError = err instanceof Error ? err.message : String(err);
      console.warn("Kokoro didn't load, using the built-in voice:", voiceError);
      return null;
    }
  })());
}

type Recognition = EventTarget & {
  lang: string; continuous: boolean; interimResults: boolean;
  start(): void; stop(): void; abort(): void;
  onresult: ((e: { results: ArrayLike<ArrayLike<{ transcript: string }> & { isFinal?: boolean }> }) => void) | null;
  onerror: ((e: { error: string }) => void) | null;
  onend: (() => void) | null;
};
const Recognizer = (globalThis as unknown as { SpeechRecognition?: new () => Recognition; webkitSpeechRecognition?: new () => Recognition }).SpeechRecognition
  ?? (globalThis as unknown as { webkitSpeechRecognition?: new () => Recognition }).webkitSpeechRecognition;
export const canCall = !!Recognizer && !!navigator.mediaDevices?.getUserMedia;
export const canDictate = !!Recognizer;

/** Dictation into the box: shows what's heard so far, until stopped. Returns stop. */
export function dictate(onText: (text: string) => void, onEnd: () => void): () => void {
  return recognize(onText, () => onEnd()).stop;
}

const join = (...parts: string[]) => parts.join(" ").replace(/\s+/g, " ").trim();

/**
 * Listening that outlives the browser's own: Safari ends recognition after a pause or about a minute, mid-sentence or
 * not, so this starts it again and keeps what was heard, until stop or abort. onText gets everything so far, and
 * whether its end is still the recognizer's guess. onEnd fires once, with an error if it can't listen at all.
 */
function recognize(onText: (text: string, interim: boolean) => void, onEnd: (err?: Error) => void) {
  let stopped = false, ended = false, kept = "", rec: Recognition | null = null;
  const starts: number[] = [];
  const finish = (err?: Error) => {
    stopped = true;
    if (!ended) (ended = true), onEnd(err);
  };
  const start = () => {
    if (stopped) return finish();
    const now = Date.now();
    while (starts.length && now - starts[0]! > 4000) starts.shift();
    if (starts.push(now) > 12) return finish(new Error("speech recognition keeps stopping; check the microphone"));
    const r = (rec = new Recognizer!());
    r.lang = navigator.language;
    r.continuous = true;
    r.interimResults = true;
    let said = "";
    r.onresult = (e) => {
      const results = Array.from(e.results);
      said = join(...results.map((x) => x[0]!.transcript));
      onText(join(kept, said), !results.at(-1)?.isFinal);
    };
    r.onerror = (e) => {
      if (e.error === "not-allowed" || e.error === "service-not-allowed") finish(new Error("speech recognition is blocked; on iPhone, turn on Siri & Dictation"));
    };
    r.onend = () => {
      kept = join(kept, said);
      if (stopped) finish();
      else setTimeout(start, 250);
    };
    r.start();
  };
  start();
  return { stop: () => ((stopped = true), rec?.stop()), abort: () => ((stopped = true), rec?.abort()) };
}

export type CallState = "loading" | "listening" | "thinking" | "speaking";
export interface CallOptions {
  voice: () => string;
  /** How fast the reply is read, 1 being normal. */
  speed: () => number;
  /** Scales how long a pause sends your turn (see pauseMs). */
  pause: () => number;
  /** "warm" runs Kokoro through outputFor's EQ and compression; "raw" plays it dry. */
  finish: () => string;
  /** Sends what was said; returns the reply, or null if it failed or `cancel` aborted it (then nothing is saved). */
  ask: (text: string, cancel: AbortSignal) => Promise<string | null>;
  /** The reply was talked over: this note goes on the next message. */
  interrupted: (note: string) => void;
  /** Speaking finished, cut off or not. */
  spoken: () => void;
  heard: (text: string) => void;
  state: (s: CallState, note?: string) => void;
}

/**
 * How long a pause ends your turn on a call: Squiggle's 1.2 s after a settled phrase, 2.2 s while the recognizer is
 * still guessing, and 3.5 s after "um" or a word a sentence rarely ends on ("play the", "do you have like"). The
 * "Pause before sending" setting scales all three.
 */
export const pauseMs = (text: string, interim: boolean, scale = 1) => Math.round((TRAILING.test(text) ? 3500 : interim ? 2200 : 1200) * scale);
const words = (text: string) => text.split(/\s+/).filter(Boolean).length;
/** Whether more was said than was sent; the recognizer rewording what it already heard doesn't count. */
export const saidMore = (sent: string, now: string) => words(now) > words(sent);
const TRAILING =
  /\b(?:u+h+|u+m+|h?m+|e+r+m*|ah+|like|and|but|or|so|because|cause|the|a|an|to|of|for|with|in|on|at|from|about|my|your|his|her|their|our|i|i'm|is|was|are|were|be|that|if|then|than|just|actually|really|want|wanna|gonna|gotta|kinda|can|could|would|should|will|do|does|did|have|has|it's|what's|um+)[\s,.…-]*$/i;
// Talking over a reply: this loud (RMS, after echo cancellation) for this long. The phone's own speaker shouldn't reach it.
const BARGE_LEVEL = 0.05;
const BARGE_MS = 300;

/**
 * Where Kokoro's audio goes. Kokoro hands back dry, raw 24 kHz speech; "warm" masters it a little like the big voice
 * apps do: cut rumble, a touch of low warmth, tame the harsh top, and a gentle compressor so it sits close and even.
 * Built once per context, so every sentence shares one chain.
 */
const chains = new WeakMap<BaseAudioContext, AudioNode>();
export function outputFor(ctx: BaseAudioContext, finish: string): AudioNode {
  if (finish !== "warm") return ctx.destination;
  let input = chains.get(ctx);
  if (input) return input;
  const filter = (type: BiquadFilterType, frequency: number, gain = 0, Q = 0.707) => new BiquadFilterNode(ctx, { type, frequency, gain, Q });
  const nodes: AudioNode[] = [
    filter("highpass", 80),
    filter("lowshelf", 200, 3), // body
    filter("peaking", 3000, -1.5, 1), // the slightly synthetic edge lives around here
    filter("highshelf", 8000, -3), // soften sibilance
    // No makeup gain: louder always sounds "better", which would rig a Warm vs Raw comparison.
    new DynamicsCompressorNode(ctx, { threshold: -24, knee: 12, ratio: 3, attack: 0.005, release: 0.2 }),
  ];
  nodes.reduce((a, b) => a.connect(b)).connect(ctx.destination);
  chains.set(ctx, (input = nodes[0]!));
  return input;
}

/** Starts a call. Must run inside the tap, so iPhone lets audio play. Returns the hang-up function. */
export function startCall(opts: CallOptions): () => void {
  stopReading();
  const stop = new AbortController();
  const signal = stop.signal;
  const audio = new AudioContext();
  void audio.resume();
  Sounds.unlock();
  speechSynthesis.speak(new SpeechSynthesisUtterance("")); // unlocks the built-in voice on iPhone
  keepAwake(signal);
  let tooSlow = false;
  /** Said once, the next time the call is listening. */
  let notice = "";

  void (async () => {
    opts.state("loading");
    // One mic stream for the whole call, echo-cancelled, only used to notice talking over a reply.
    const mic = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
    signal.addEventListener("abort", () => mic.getTracks().forEach((t) => t.stop()));
    const analyser = audio.createAnalyser();
    analyser.fftSize = 1024;
    audio.createMediaStreamSource(mic).connect(analyser);
    if (opts.voice() !== "builtin") {
      opts.state("loading", "loading the voice, about 90 MB the first time");
      await loadKokoro((pct) => opts.state("loading", `loading the voice, ${pct}%`));
    }
    if (!signal.aborted) Sounds.ready();
    while (!signal.aborted) {
      opts.state("listening", notice || (voiceError && opts.voice() !== "builtin" ? "(Kokoro didn't load, using this device's voice)" : undefined));
      notice = "";
      // Listening goes on while the reply is on its way: words said then cancel it, and the whole thing goes as one
      // turn after the next pause, so a pause mid-thought doesn't get an answer to half a sentence.
      const heard = listen(signal, opts.heard, opts.pause());
      let reply: string | null = null;
      try {
        let text = await heard.pause();
        while (text && !signal.aborted) {
          opts.state("thinking");
          const asking = new AbortController();
          const got = await Promise.race([opts.ask(text, asking.signal), heard.more().then(() => undefined)]);
          if (got !== undefined) {
            reply = got;
            break;
          }
          asking.abort();
          opts.state("listening");
          text = await heard.pause();
        }
      } finally {
        heard.stop();
      }
      if (!reply || signal.aborted) continue;
      opts.state("speaking");
      // A voice that fails mid-reply hands over to the built-in one for the rest of the call.
      await speak(reply, analyser, signal).catch((err) => {
        console.warn(err);
        tooSlow = true;
        notice = "(switched to this device's voice, Kokoro stopped working)";
      });
      opts.spoken();
    }
  })().catch((err) => {
    if (!signal.aborted) opts.state("listening", err instanceof Error && err.name === "NotAllowedError" ? "the mic is blocked, allow it in the browser's settings" : String(err));
  });

  /** Plays the reply sentence by sentence, making the next while one plays, until done or talked over. */
  async function speak(reply: string, analyser: AnalyserNode, signal: AbortSignal) {
    const parts = sentences(speakable(reply));
    const tts = opts.voice() === "builtin" || tooSlow ? null : await loadKokoro(() => {});
    const barge = new AbortController();
    const off = () => barge.abort();
    signal.addEventListener("abort", off);
    const watching = watchForTalk(analyser, barge);
    const make = (text: string) => timed(tts!.generate(text, { voice: opts.voice(), speed: opts.speed() }));
    let next = tts ? make(parts[0]!) : null;
    try {
      for (let i = 0; i < parts.length; i++) {
        let played: number;
        if (tts && next && !tooSlow) {
          const { value, ms } = await next;
          const seconds = value.audio.length / value.sampling_rate;
          // Taking over twice as long to make as to play means long gaps; the built-in voice takes over for the rest of the call.
          if (ms / 1000 > seconds * 2) {
            tooSlow = true;
            opts.state("speaking", "(switched to this device's voice, Kokoro was too slow)");
          }
          next = i + 1 < parts.length ? make(parts[i + 1]!) : null;
          played = await play(audio, value, barge.signal);
        } else played = await say(parts[i]!, barge.signal);
        if (played < 1) {
          if (!signal.aborted) opts.interrupted(interruptNote(parts, i, played));
          return;
        }
      }
    } finally {
      barge.abort();
      await watching;
      signal.removeEventListener("abort", off);
    }
  }

  /** Aborts `barge` (which stops what's playing) when talking is heard; resolves once `barge` is aborted either way. */
  function watchForTalk(analyser: AnalyserNode, barge: AbortController): Promise<void> {
    const data = new Float32Array(analyser.fftSize);
    let loudSince = 0;
    return new Promise((resolve) => {
      const tick = setInterval(() => {
        analyser.getFloatTimeDomainData(data);
        const rms = Math.sqrt(data.reduce((a, x) => a + x * x, 0) / data.length);
        const now = performance.now();
        if (rms < BARGE_LEVEL) loudSince = 0;
        else if (!loudSince) loudSince = now;
        else if (now - loudSince > BARGE_MS) barge.abort();
      }, 30);
      barge.signal.addEventListener("abort", () => (clearInterval(tick), resolve()), { once: true });
    });
  }

  function play(ctx: AudioContext, a: { audio: Float32Array; sampling_rate: number }, cut: AbortSignal): Promise<number> {
    return new Promise((resolve) => {
      const buffer = ctx.createBuffer(1, a.audio.length, a.sampling_rate);
      buffer.copyToChannel(a.audio as Float32Array<ArrayBuffer>, 0);
      const src = ctx.createBufferSource();
      src.buffer = buffer;
      src.connect(outputFor(ctx, opts.finish()));
      const start = ctx.currentTime;
      const end = (fraction: number) => {
        src.onended = null;
        try { src.stop(); } catch {}
        resolve(fraction);
      };
      src.onended = () => end(1);
      if (cut.aborted) return end(0);
      cut.addEventListener("abort", () => end((ctx.currentTime - start) / buffer.duration), { once: true });
      src.start();
    });
  }

  function say(text: string, cut: AbortSignal): Promise<number> {
    return new Promise((resolve) => {
      const u = new SpeechSynthesisUtterance(text);
      u.rate = opts.speed();
      const start = performance.now();
      const guess = (text.split(" ").length * 330) / u.rate; // ~180 words a minute at normal speed
      const end = (fraction: number) => {
        u.onend = null;
        speechSynthesis.cancel();
        resolve(fraction);
      };
      u.onend = () => end(1);
      u.onerror = () => end(1);
      if (cut.aborted) return end(0);
      cut.addEventListener("abort", () => end(Math.min(0.99, (performance.now() - start) / guess)), { once: true });
      speechSynthesis.speak(u);
    });
  }

  return () => {
    stop.abort();
    speechSynthesis.cancel();
    void audio.close();
    Sounds.hungUp();
  };
}

/**
 * Keeps the screen on until the signal aborts, so the phone doesn't lock mid-call, mid-reply or mid-read. The browser
 * drops the lock whenever the page is hidden, so it's asked for again each time the page comes back. Browsers without
 * it just lock as usual.
 */
export function keepAwake(signal: AbortSignal) {
  if (!("wakeLock" in navigator)) return;
  let lock: WakeLockSentinel | null = null;
  const take = async () => {
    if (signal.aborted || document.visibilityState !== "visible" || (lock && !lock.released)) return;
    try {
      const got = await navigator.wakeLock.request("screen");
      if (signal.aborted) void got.release();
      else lock = got;
    } catch (err) {
      console.warn("wake lock", err);
    }
  };
  void take();
  document.addEventListener("visibilitychange", take, { signal });
  signal.addEventListener("abort", () => void lock?.release(), { once: true });
}

async function timed<T>(p: Promise<T>) {
  const t = performance.now();
  const value = await p;
  return { value, ms: performance.now() - t };
}

/**
 * Listens through the browser's own restarts until stopped. pause() resolves with everything said once there's a pause
 * after some new words (see pauseMs), or "" if listening was stopped; more() resolves once words come in past what
 * pause() last gave. heard gets the words, except the recognizer rewording what pause() already gave.
 */
export function listen(signal: AbortSignal, heard: (text: string) => void, scale: number) {
  let text = "", sent = "", paused = false, stopped = false;
  let ended: Error | null | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const waiters = new Set<() => void>();
  const wake = () => waiters.forEach((w) => w());
  const until = (ok: () => boolean) =>
    new Promise<void>((resolve) => {
      const check = () => void (ok() && (waiters.delete(check), resolve()));
      waiters.add(check);
      check();
    });
  const session = recognize(
    (t, interim) => {
      if (stopped) return; // Safari sends one last result after stop, which would bring back what was just sent
      text = t;
      paused = false;
      if (!sent || saidMore(sent, t)) heard(t);
      clearTimeout(timer);
      if (t) timer = setTimeout(() => ((paused = true), wake()), pauseMs(t, interim, scale));
      wake();
    },
    (err) => {
      clearTimeout(timer);
      ended = err ?? null;
      wake();
    },
  );
  const stop = () => {
    stopped = true;
    clearTimeout(timer);
    signal.removeEventListener("abort", stop);
    session.abort();
  };
  signal.addEventListener("abort", stop);
  if (signal.aborted) stop();
  return {
    async pause() {
      await until(() => ended !== undefined || (paused && saidMore(sent, text)));
      if (ended) throw ended;
      return ended === null ? "" : (sent = text);
    },
    more: () => until(() => saidMore(sent, text)),
    stop,
  };
}

// ---- Reading one message aloud ----

/**
 * Whether reading can start without stalling later: with `ready` seconds of speech made, `left` seconds still to make,
 * and `rate` seconds it takes to make one second, the rest must land before playback catches up (10% to spare).
 */
export const canStart = (ready: number, left: number, rate: number) => ready >= left * (rate - 1) * 1.1;

export type ReadState = "loading" | "playing" | "paused" | "done";
export interface Reader {
  pause(): void;
  resume(): void;
  restart(): void;
  stop(): void;
}
let reading: Reader | null = null;
export const stopReading = () => reading?.stop();

/** Reads one message with the call's voice. Must run inside the tap. Starting another stops this one. */
export function readAloud(text: string, voice: string, speed: number, finish: string, state: (s: ReadState) => void): Reader {
  stopReading();
  const parts = sentences(speakable(text));
  const ctx = new AudioContext();
  void ctx.resume();
  const builtin = voice === "builtin";
  // Made once, so pause and restart don't make them again.
  const made: Promise<AudioBuffer | null>[] = [];
  const make = (i: number) =>
    (made[i] ??= loadKokoro(() => {}).then(async (tts) => {
      if (!tts) return null;
      const a = await tts.generate(parts[i]!, { voice, speed });
      const b = ctx.createBuffer(1, a.audio.length, a.sampling_rate);
      b.copyToChannel(a.audio as Float32Array<ArrayBuffer>, 0);
      return b;
    }));
  let run = 0;
  let src: AudioBufferSourceNode | null = null;
  // The screen stays on from the tap until it's done or stopped. Each start or restart takes a fresh lock.
  let awake = new AbortController();
  const sleep = () => awake.abort();

  async function go(me: number) {
    sleep();
    awake = new AbortController();
    keepAwake(awake.signal);
    state(builtin ? "playing" : "loading");
    // Queue every sentence now, so the voice never sits idle while one plays (that idling was the gap between sentences).
    if (!builtin) parts.forEach((_, i) => void make(i).catch(() => {}));
    // A phone can make speech slower than it plays it, so hold off until the rest will be ready in time.
    if (!builtin && (await loadKokoro(() => {}))) {
      const t0 = performance.now();
      const total = parts.join("").length;
      for (let i = 0, ready = 0, chars = 0; i < parts.length && me === run; i++) {
        const b = await make(i).catch(() => null);
        if (!b) break;
        ready += b.duration;
        chars += parts[i]!.length;
        if (canStart(ready, ((total - chars) / chars) * ready, (performance.now() - t0) / 1000 / ready)) break;
      }
    }
    for (let i = 0; i < parts.length && me === run; i++) {
      const buffer = builtin ? null : await make(i).catch(() => null);
      if (me !== run) return;
      if (ctx.state !== "suspended") state("playing");
      await new Promise<void>((done) => {
        if (buffer) {
          src = ctx.createBufferSource();
          src.buffer = buffer;
          src.connect(outputFor(ctx, finish));
          src.onended = () => done();
          src.start();
        } else {
          const u = new SpeechSynthesisUtterance(parts[i]!);
          u.rate = speed;
          u.onend = u.onerror = () => done();
          speechSynthesis.speak(u);
        }
      });
    }
    if (me === run) {
      sleep();
      state("done");
      if (reading === reader) reading = null;
    }
  }
  const halt = () => {
    run++;
    if (src) (src.onended = null), src.stop();
    src = null;
    speechSynthesis.cancel();
  };
  const reader: Reader = {
    pause: () => (speechSynthesis.pause(), void ctx.suspend(), state("paused")),
    resume: () => (speechSynthesis.resume(), void ctx.resume(), state("playing")),
    restart: () => (halt(), void ctx.resume(), void go(run)),
    stop: () => {
      halt();
      sleep();
      if (!builtin) void loadKokoro(() => {}).then((tts) => tts?.cancel());
      void ctx.close();
      if (reading === reader) reading = null;
      state("done");
    },
  };
  reading = reader;
  void go(run);
  return reader;
}
