# Little Beep

Gemma 4 E2B runs on your Mac through Ollama. It selects speech, facial expressions, and head movements using native model tool calls. The preview plays each valid action as it arrives. A plain text reply plays as speech if the model skips the speech tool. Type to talk and hear replies through your browser's speech synthesis.

## Run the preview

Open Ollama, or start it in a separate terminal with `ollama serve`. If you need the model, run `ollama pull gemma4:e2b`. From the Beep repo:

```sh
node apps/stackchan/server.mjs
```

Open <http://127.0.0.1:8787/> and try “Look left, look right, then tell me what you saw.” Set `BEEP_STACKCHAN_MODEL` to use a different local Ollama model that supports tools.

This preview runs in its own browser tab and uses the same named poses and bounded angles as the MOD. The upstream Stack-chan WebAssembly simulator does not expose the physical firmware's HTTP listener. The preview uses a CSS robot and your browser's voice. Session context is kept in the tab for the last six exchanges, separate from Beep's web app and CLI history.

## Build for a physical Stack-chan

1. Use the Stack-chan community firmware and matching MOD compiler with Host API 9. Follow the [upstream firmware setup](https://github.com/stack-chan/stack-chan/tree/develop/firmware).
2. Copy this project's `mod/` contents into `firmware/mods/examples/beep/` in the Stack-chan checkout. Set a random token of at least 24 characters in the copied `config.js`.
3. From the Stack-chan checkout's `firmware/` directory, build with `npm run mod:build -- mods/examples/beep/manifest.json`. Use the upstream MOD installer for the matching device and firmware. In the robot's drawer, choose **Toggle Beep connection** after Wi-Fi is up.
4. From the Beep repo, start the same bridge with the robot's address and token. Use this mode on a trusted LAN since the robot's connection uses HTTP.

```sh
BEEP_STACKCHAN_DEVICE=http://ROBOT_IP:8080 BEEP_STACKCHAN_TOKEN=YOUR_TOKEN node apps/stackchan/server.mjs
```

The browser still accepts typed prompts and mirrors gestures. The physical robot supplies voice playback in this mode.
