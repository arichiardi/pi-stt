# pi-stt - speech-to-text for pi

Speech-to-text for the [Pi](https://pi.dev) coding agent. Today it gives you
full-duplex realtime voice over the OpenAI Realtime API (`/v1/realtime`). Over
time it will also add transcription agent tools (audio files, voice notes) so Pi
can transcribe on demand, not only in a live session.

> **Origin and credit.** This project started as a fork of
> [`pi-voice-realtime`](https://github.com/IgorGuariroba/pi-voice-realtime) and
> is evolving it. All credit for the original code, the Codex `/voice` parity
> work, and the realtime architecture goes to **[@IgorGuariroba](https://github.com/IgorGuariroba)**.
> It is MIT licensed. See [Origin and attribution](#origin-and-attribution).

```
/stt-live
  → opens a realtime session (microphone open, client VAD)
  → you speak; the voice model answers by voice
  → a work request → background_agent → a normal Pi agent turn
  → when it finishes, the result returns as [BACKEND] + function_call_output (ADR 0002)
  → the voice model summarizes in 1–3 spoken sentences
```

## Roadmap

- **v1 (done):** realtime voice sessions over `/v1/realtime` (OpenAI Realtime),
  client-side VAD for self-hosted `/v1/realtime` servers such as llama.cpp,
  and session modes (dictate / unattended / debug).
- **Next:** transcription agent tools - transcribe a file, a voice note, or a
  meeting on demand, outside a live session.

## Install

Requirements:

- Linux with PulseAudio/PipeWire, `pactl`, `parec`, `pacat`, and
  `module-echo-cancel` with WebRTC AEC.
- An OpenAI credential with access to the Realtime API.

```bash
pi install npm:@ar-llm/pi-stt
```

Restart Pi or run `/reload`, then run `/stt-live`.
To update an existing npm install, run `pi update --extensions`.

## Usage

| Command / key | Effect |
|---|---|
| `/stt-live` or `/stt-live start` or `/stt-live dictate` | start the session in dictation mode: your words land in the editor, ENTER sends them as a normal turn |
| `/stt-live unattended` | start in **unattended (experimental)** mode: your words appear in the session and reach the agent automatically, no ENTER; the voice model can delegate work |
| `/stt-live debug` | start a test session (voice link only): your transcript prints in the console, nothing reaches the pi session |
| `/stt-live stop` | end the session and release mic/player; while a session is active, any other `/stt-live` argument toggles it off instead of restarting |
| `/stt-live mute` / `unmute` | microphone (does not affect playback) |
| `f9` | toggle mute |
| `/stt-live settings` | choose the voice; ↑↓ plays a preview (sample is generated once and cached in `<agentDir>/voice/previews/`) (applies to the next session) |
| `/stt-live status` | state, mode, voice, model, credential, devices |

UI: a single line above the editor (`● listening  ▁ ▂ ▄ ▆ █ ▅ ▃ ▂ ▁ ▁`)
plus a line in the native footer (`voice ● listening`), which keeps showing
tokens/git/model. The transcript is not echoed in either: in dictation it is in
the editor, otherwise it is a message in the session stream. Per mode, consolidated
speech is:

- **dictate** (default): appended to the editor (`setEditorText`); press ENTER to
  send it as a normal user turn. The voice model is a silent listener (no tools,
  no audio, no response).
- **unattended** (experimental): your words reach the agent without ENTER. The
  route is decided from the session echo (ADR 0006): on ASR-only providers and on
  transcribe-only models (ADR 0012) the words become an agent turn directly;
  on conversation providers they are a visible `[USER]` / `[VOICE]` message the
  agent evaluates in the model context. The voice model can delegate work via
  `background_agent`.
- **debug**: link test, the pi session is not touched: no messages, no
  delegation, no startup context. Two variants, picked per provider by the
  `debugResponds` key in `stt.json`:
  - `false` (default): a transcription session — your words come back as a 🎙️
    console line, the model does not answer.
  - `true`: a text-only conversation — the model answers in text, the reply
    prints as a 🔊 console line (your own words are not transcribed).

## Credential

The normal path is Pi's own login. The extension reads the same credential:

```
/login openai
/stt-live status   # credential: ok
```

Precedence: `OPENAI_API_KEY` → `PI_VOICE_API_KEY` → the `openai` entry in
`<agentDir>/auth.json` (where `/login openai` writes). `agentDir` is
`$PI_CODING_AGENT_DIR` or `~/.config/pi/agent`. The environment
variables are for temporary use or CI.

## Configuration

`<agentDir>/ar-llm/stt.json`. Keyed by provider name. The active entry is pi's
`settings.json.defaultProvider` (falls back to the first key). Each entry holds
the model, voice, an optional provider `voices` list, and VAD.

```json
{
  "userNickname": "ada",
  "providers": {
    "openai": {
      "model": "gpt-realtime-2.1-mini",
      "voice": "marin",
      "muteOnStart": false,
      "vad": { "engine": "server", "mode": "aggressive", "onsetMs": 60, "hangoverMs": 700, "prefillMs": 450, "commitResponse": true }
    },
    "pelagic-ai": {
      "model": "liquid/LFM3-Omni-2B",
      "voice": "female",
      "voices": ["female", "male"],
      "language": "en",
      "vad": { "engine": "fvad" }
    }
  }
}
```

`voices` is the list the provider accepts. `/stt-settings voice` shows it. When
absent, the OpenAI voice catalog is the default. The voice preview (↑↓) is
OpenAI-only; other providers show it as text.

`language` is the spoken reply language (BCP-47: `en`, `pt`, `es`, `zh`, ...).
It is sent as `audio.output.language` and `audio.input.transcription.language`.
llama.cpp/LFM3 uses it to pick the reply language; OpenAI derives it and the
field is omitted when unset. The value also fills `{{ language }}` in prompt
templates with the English name of the code (`"en"` becomes `English`), and
the built-in defaults use it directly: dictate gets a transcription clause
and unattended gets a language section when the code is set. Set it with
`/stt-settings language <code>`.

`prompt` replaces the system instructions sent to the model for that provider.
The built-in default is the unattended prompt for `unattended` and the backend
agent prompt + realtime persona for the other modes. Use a short provider
persona; the startup context is appended. With a custom `prompt` you must
re-add the `background_agent` delegation guidance if you want delegation.

`prompts` overrides the system instructions for a single mode instead of the
whole provider. Keys are mode ids (`dictate`, `unattended`, `debug`). A value
is either inline text or `{ "file": "<path>" }`, which loads the prompt from a
file. A `prompts[mode]` value wins over the provider `prompt`, which wins over
the built-in default.

A file path can be absolute, start with `~`, or be relative to `stt.json`
(resolved against `<agentDir>/ar-llm/`). Prompt content is a template:
`{{ user_nickname }}` is replaced with the user's nickname, and `{{ language }}`
is replaced with the English name of the provider `language` code. Any other
`{{ ... }}` token is left as written. If the file is missing or unreadable, the
mode falls back to its built-in default and a warning is written to the debug
log.

> [!WARNING]
> `{{ language }}` substitutes only when the provider entry has `language`
> set. Without it, the token stays as literal text in the prompt the model
> receives, for example `Always respond in {{ language }}.`. Unknown codes
> (outside the `/stt-settings` list) behave the same. Set `language` in the
> provider entry or with `/stt-settings language <code>`.

`userNickname` sits at the top level of `stt.json` (not per-provider) and fills
`{{ user_nickname }}` in prompt templates. When blank or unset, the literal
`user` is used.

The current AEC path uses the default PulseAudio/PipeWire devices. Explicit ALSA
devices are rejected so playback cannot bypass the echo reference.

## Audio

PCM16LE mono 24 kHz, 20 ms frames (960 bytes). The active path requires Linux,
`pactl`, `parec`, `pacat`, and `module-echo-cancel` with WebRTC AEC.

Each session creates a processed source and a reference sink with unique names:
`parec` reads the source with a 30 ms buffer to track speech on the meter;
`pacat` sends the whole answer to the sink. The module cancels echo locally and
keeps full-duplex. Global default devices are not changed. Stop and failures end
the processes and request module unload. If AEC does not load, the session does
not fall back to raw capture.

macOS/Windows are not supported by the current AEC path. The older
backend-selection functions remain in `src/audio.ts`, but `/stt-live` does not use them.

This backend uses WebRTC AEC from the audio server. It is not a Sonora-style
helper. Creating the routes does not prove echo reduction. Acoustic
measurement and speaker validation are still pending.

## Client VAD (turn detection)

Self-hosted servers such as `llama.cpp` `/v1/realtime` report
`turn_detection: null`. They do not detect turn boundaries. The client decides
the boundary with a Voice Activity Detection (VAD) gate. This is off by default.
OpenAI keeps server VAD when `engine` is `off`.

Pick a `vad.engine`:

| Engine | What it is | Cost |
|---|---|---|
| `fvad` | WebRTC VAD (libfvad, GMM) through `@ozymandiasthegreat/vad` (WASM). The mobile/Android algorithm. | ~53 KB, no model download |
| `rms` | Pure-TypeScript RMS gate. The fallback. | zero extra dependency |
| `server` | No client VAD. Server VAD is kept (OpenAI default). | none |

The gate resamples 24 kHz capture to 16 kHz. It scores 10 ms frames. A turn
opens after `onsetMs` of speech. It closes after `hangoverMs` of silence. That
silence is the commit point. `prefillMs` keeps a short pre-roll so the first
syllable is not lost. `commitResponse` sends `response.create` after each
`input_audio_buffer.commit`.

When a client engine is active, the session update sends `turn_detection: null`.
This stops double turn boundaries. The gate drives barge-in locally.

The main engine falls back to `rms` with a warning if the WASM module does not
load. A scorer failure makes the gate fail open: it forwards all audio and warns
once. The microphone never freezes.

`@ozymandiasthegreat/vad` ships its WASM in the npm package. `npm install` brings
it. `brew install libfvad` does not exist on macOS. The WASM path is used in
production. AEC capture uses PulseAudio/PipeWire (`parec`/`pacat`) and is Linux,
so validate VAD on Linux with `llama.cpp`. See `docs/plan-implementation.md`.

Set a client engine to try it:

```json
{ "vad": { "engine": "fvad", "mode": "aggressive" } }
```

## Implementation notes (what and why)

| Aspect | This extension | Why |
|---|---|---|
| Auth | `/v1/realtime` + API key | ChatGPT `intent=quicksilver` is not public |
| Transport auth | `ws` + `Authorization` | GA does not send `OpenAI-Beta`; see below |
| Transport | WebSocket PCM16 | same model and same VAD; avoids native `wrtc` |
| Audio / AEC | PulseAudio/PipeWire WebRTC AEC + `parec`/`pacat` | Linux backend; acoustic parity pending |
| Turn detection | Client VAD (libfvad/RMS) when `vad.engine` is not `off`; server VAD when off | self-hosted servers report `turn_detection: null` |
| Handoff | `background_agent`, `remain_silent` tools, fixed return texts | delegation + silence (ADR 0002) |
| Modules | `src/socket.ts` + `src/realtime.ts` + `src/audio.ts` | - |

### Transport

`import("ws")` fails from the extension directory, but
`createRequire(process.argv[1])("ws")` works: `process.argv[1]` is the Pi
entrypoint, which owns the `node_modules` where `ws` lives. This keeps the GA
handshake (headers). If that resolution fails (running outside Pi),
the extension falls back to Node's global `WebSocket`, which **does not** accept
headers, and then swaps the API key for an ephemeral client secret in a
subprotocol. The active mode shows in `/stt-live status`:
`transport: ws|global-websocket · auth: header|ephemeral-subprotocol`.

### Payload dialect

Only the GA format (`session.update`). The beta dialect was removed: it is not
used. `session.update` errors are reported, with no resubmit in a
different format.

### OpenRouter does not serve realtime mode

OpenRouter offers `/api/v1/audio/speech` (TTS), `/api/v1/audio/transcriptions`
(STT), and `gpt-audio` via `/chat/completions`, but it **does not** expose a
duplex session endpoint (`/v1/realtime`). Without it there is no continuous VAD,
barge-in, or streamed spoken answer. Using OpenRouter would require a different
mode (record → transcribe → agent → TTS), which is out of v1 scope.

What the current implementation supports: spoken answer from the model itself,
delegation as
`background_agent` with a `<realtime_delegation>` envelope, progress and result
as `[BACKEND]`, `function_call_output` on completion and on steer, a one-at-a-time
`response.create` queue, barge-in with `conversation.item.truncate`, speech in
the agent history, and `remain_silent`.

## Tests

```bash
node --test "test/**/*.test.ts"
```

The suite also covers realtime session lifecycle, the GA handshake, and AEC
route ownership (creation commands, pair usage, idempotent unload). These tests
do not measure canceler acoustic performance.

Offline coverage: GA event parser with a fixture, V2 `session.update` payload
(VAD, tools, instructions), delegation envelope, `response.create` queue,
truncate on barge-in, handoff cycle with a fake socket
(`test/integration.test.ts`), startup context, and PCM framing.

## Validation status

Proven: the offline tests above, real conversation with transcript and spoken
answer in Pi, and visual meter validation. Real capture through the AEC path
delivered blocks every 27–32 ms after startup, with the buffer set to 30 ms.

Still pending specific E2E validation: acoustic quality of echo cancellation,
barge-in against the server, and the full delegation cycle
speech → agent task → spoken answer.

## Known limits

- Device picker and persistent captions are deferred to v2 (scope decision).
- No reconnect phase: a WebSocket drop ends the session (no reconnect in v1).
- No transcript-tail-flush with a turn: speech goes to history immediately, so no
  buffer remains at close.
- Without an OpenAI key, `/stt-live` warns and opens no session - there is no local
  fallback.
- The session keeps the microphone open until it stops: `/stt-live stop` (or
  repeating `/stt-live`, which toggles an active session off), which consumes
  audio even in silence.

## Origin and attribution

This project is a fork, and it evolves that fork.

- **Started from:** [`pi-voice-realtime`](https://github.com/IgorGuariroba/pi-voice-realtime),
  an MIT-licensed Pi extension by **[@IgorGuariroba](https://github.com/IgorGuariroba)**.
- **Credit:** the original implementation, the Codex `/voice` parity design, the
  realtime/transport/audio architecture, the ADRs in [docs/adr/](docs/adr/), and
  the test suite come from upstream. Thank you, Igor.
- **Upstream license:** MIT, copyright (c) 2026 Igor Guariroba. The
  [LICENSE](LICENSE) file is kept as in upstream.

Changes in this fork build on top of that work. The upstream README and ADRs
remain the source of truth for the design and provenance.
