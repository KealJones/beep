// Voice: calls, the dictation mic and reading a message aloud (voice.ts does the listening and speaking).

import * as Voice from "../voice.ts";
import { config } from "../state.ts";
import { saveToGitHub } from "../sync.ts";
import { $, callState, el, input, log, setStatus } from "./dom.ts";
import { showTyping } from "./transcript.ts";
import { ask, sync } from "./composer.ts";
import { missing, openSettings } from "./settings.ts";

// Voice calls: tap the mic to start, tap again to hang up. Talking over a reply stops it.
export const callButton = $<HTMLButtonElement>("call");
const heardVocab = () => ({ ...Voice.VOCAB, ...Voice.parseVocab(config.get<string>("vocab")) });
const fixHeard = (text: string) => Voice.fixWords(text, heardVocab());
export let hangUp: (() => void) | null = null;
const CALL_STATES = { loading: "getting ready…", listening: "listening…", thinking: "thinking…", speaking: "speaking…" };
function endCall() {
  hangUp?.();
  hangUp = null;
  callButton.classList.remove("pending");
  callButton.setAttribute("aria-pressed", "false");
  callButton.setAttribute("aria-label", "Start a voice call");
  // A reply on its way keeps going after hang up, just not read aloud, so its typing bubble and tool calls stay.
  if (!log.querySelector(".typing-row")) showTyping(false);
  callState.hidden = true;
  showHeard("");
  sync();
}

// What a call is hearing shows as a faint bubble at the bottom of the chat, not in the box, so nothing resizes as the
// words come in. Sending the turn swaps it for the real message.
const ghost = el("div", "row user ghost");
ghost.append(el("div", "bubble last still"));
function showHeard(text: string) {
  if (!text) return ghost.remove();
  ghost.firstElementChild!.textContent = text;
  log.querySelector(".empty")?.remove();
  if (!ghost.isConnected) log.append(ghost);
  log.scrollTop = log.scrollHeight;
}

// The mic in the box types what you say; it doesn't send.
const dictateButton = $<HTMLButtonElement>("dictate");
dictateButton.hidden = !Voice.canDictate;
export let stopDictating: (() => void) | null = null;
dictateButton.addEventListener("click", () => {
  if (stopDictating) return stopDictating();
  const before = input.value.trimEnd();
  dictateButton.setAttribute("aria-pressed", "true");
  stopDictating = Voice.dictate(
    (text) => {
      input.value = before ? `${before} ${text}` : text;
      sync();
    },
    () => {
      stopDictating = null;
      dictateButton.setAttribute("aria-pressed", "false");
      input.focus();
    },
  );
});
const reader = $("reader");
const readerState = $("reader-state");
const readerPause = $<HTMLButtonElement>("reader-pause");
let reading: Voice.Reader | null = null;
/** Reads a message aloud, with its bar to pause, restart or stop it. */
export function readAloud(text: string) {
  if (hangUp) endCall();
  reading = Voice.readAloud(text, config.get<string>("voice"), Number(config.get("speed")), config.get<string>("finish"), (s) => {
    reader.hidden = s === "done";
    readerState.textContent = s === "loading" ? "Loading the voice…" : s === "paused" ? "Paused" : "Reading aloud";
    reader.classList.toggle("paused", s === "paused");
    reader.classList.toggle("loading", s === "loading");
    readerPause.setAttribute("aria-label", s === "paused" ? "Resume" : "Pause");
    if (s === "playing" && Voice.voiceError && config.get<string>("voice") !== "builtin") setStatus(`Using this device's voice; Kokoro didn't load: ${Voice.voiceError}`);
  });
}
readerPause.addEventListener("click", () => (reader.classList.contains("paused") ? reading?.resume() : reading?.pause()));
$("reader-restart").addEventListener("click", () => reading?.restart());
$("reader-stop").addEventListener("click", () => reading?.stop());

callButton.addEventListener("click", () => {
  if (hangUp) return endCall();
  if (missing()) {
    setStatus(missing());
    return openSettings("model");
  }
  // Pulses while getting ready; turns red once it's really listening.
  callButton.classList.add("pending");
  callButton.setAttribute("aria-label", "Hang up");
  let note = "";
  hangUp = Voice.startCall({
    voice: () => config.get<string>("voice"),
    speed: () => Number(config.get("speed")),
    pause: () => Number(config.get("pause")),
    finish: () => config.get<string>("finish"),
    ask: async (text, cancel) => {
      showHeard("");
      // A reply that was talked over stays whole; the note on this message says where they stopped hearing it.
      // The model and the saved turn keep what was heard, with hints on likely mishearings; the screen shows the fixes.
      text = Voice.markWords(text, heardVocab());
      const answer = await ask(note ? `${note}\n\n${text}` : text, true, cancel);
      if (answer) note = ""; // a cancelled turn goes again with the note
      return answer;
    },
    interrupted: (n) => (note = n),
    spoken: () => saveToGitHub(),
    heard: (text) => showHeard(fixHeard(text)),
    state: (s, detail) => {
      callState.textContent = detail ? `${CALL_STATES[s]} ${detail}` : CALL_STATES[s];
      callState.hidden = false;
      if (s !== "loading" && callButton.classList.contains("pending")) {
        callButton.classList.remove("pending");
        callButton.setAttribute("aria-pressed", "true");
      }
    },
  });
});
