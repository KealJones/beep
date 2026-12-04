// Little interface sounds, made on the fly: a rising "doo-doo-doo" when a call is ready and listening, a falling
// "doo doo" when it hangs up, and the beep on the first message after a long quiet, a new transmission (the name's
// from James Blish's "Beep", where every message ever sent rides in the beep at the start of one).

let ctx: AudioContext | null = null;

/** Run inside a tap at least once, so iPhone lets the later sounds play. */
export function unlock() {
  ctx ??= new AudioContext();
  void ctx.resume();
}

/** The Sounds setting: 0 is off, 1 is the soft default. The page hands in its settings (setLevel). */
let level = () => 1;
export const setLevel = (get: () => number) => void (level = get);

/** Plays soft notes: [frequency in Hz, start in seconds, length in seconds]. */
function notes(list: [number, number, number][], volume = 0.05) {
  volume *= level();
  if (!volume) return;
  unlock();
  const c = ctx!;
  const t0 = c.currentTime + 0.02;
  for (const [hz, at, len] of list) {
    const osc = c.createOscillator();
    const gain = c.createGain();
    osc.type = "triangle"; // a few soft overtones, so low notes still come through a phone's small speaker
    osc.frequency.value = hz;
    gain.gain.setValueAtTime(0, t0 + at);
    gain.gain.linearRampToValueAtTime(volume, t0 + at + 0.01);
    gain.gain.exponentialRampToValueAtTime(0.0001, t0 + at + len);
    osc.connect(gain).connect(c.destination);
    osc.start(t0 + at);
    osc.stop(t0 + at + len + 0.02);
  }
}

export const ready = () => notes([[262, 0, 0.1], [330, 0.11, 0.1], [392, 0.22, 0.18]]);
export const hungUp = () => notes([[330, 0, 0.12], [220, 0.15, 0.25]]);
// Low pentatonic over two octaves, so any hash comes out as a tune and never a clash.
const SCALE = [262, 294, 330, 392, 440, 523, 587, 659];

/** The beep's four quick notes, picked by the first four bytes of the conversation's SHA-256. */
export const tune = (hash: Uint8Array): [number, number, number][] => [0, 1, 2, 3].map((i) => [SCALE[hash[i]! % SCALE.length]!, i * 0.07, 0.08]);

/** The beep for this exact conversation: every message so far, hashed, like Blish's beep carrying them all. */
async function beep(convo: string) {
  if (!crypto.subtle) return notes([[523, 0, 0.09]]); // no SHA outside https: a plain beep
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(convo)));
  notes(tune(hash));
}

/** A message this long after the last one starts a new transmission and beeps. */
const QUIET_MS = 30 * 60_000;

/** Beeps if this is the first message in a while (or ever), and notes the time. Call it inside the tap. */
export function beepIfNew(convo: () => string, now = Date.now()) {
  if (level()) unlock(); // the hash is async, so the audio has to be let in while still inside the tap
  // shortcut: remembers the last send per browser, so a phone after a computer can beep again; use synced turn times once turns carry them.
  const last = Number(localStorage.getItem("beep:lastSent") ?? 0);
  localStorage.setItem("beep:lastSent", String(now));
  if (now - last > QUIET_MS) void beep(convo()).catch(() => {});
}
