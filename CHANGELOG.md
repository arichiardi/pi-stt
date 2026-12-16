# Changelog

All notable changes to this project are documented here.
This project follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [0.2.0] - 2026-12-16

### Added
- Realtime voice sessions over `/v1/realtime` (OpenAI Realtime), the `/stt-live` mode.
- Client-side VAD for self-hosted `/v1/realtime` servers (llama.cpp, `turn_detection: null`).
  Engines: `webrtc_fvad` (libfvad WASM), `rms` fallback, `off` (server VAD). Tunable
  `onsetMs`/`hangoverMs`/`prefillMs` and `commitResponse`. Fail-open on scorer failure.
- Provider capabilities from the session echo (ADR 0006) and post-connect session
  adaptation (ADR 0010): the mode adapts to what the gateway actually opened, never
  to the model name.
- Unattended hands-free routing: on ASR-only and transcribe-only models the words
  become an agent turn without ENTER (ADR 0012 converges higgs to the transcription
  session); on conversation providers the words are a visible session message the
  agent evaluates in context. The voice model can delegate work via `background_agent`.
- Per-mode prompt overrides and `{{ user_nickname }}` / `{{ language }}` template
  tokens in provider prompts.
- Session modes as the first `/stt-live` argument:
  - `dictate` (default, also `start`): voice typing - the user transcript is appended
    to the editor; ENTER submits it as a normal turn. The voice model is a silent
    listener (no tools, no audio, no response).
  - `unattended` (experimental): the transcript is appended to the session as a visible
    `[USER]` / `[VOICE]` message (no turn), so the agent sees and evaluates it in the
    model context; the voice model can delegate work.
  - `debug`: test the voice link - the user transcript prints as a 🎙️ line in the
    console; nothing reaches the pi session.

### Planned
- Transcription agent tools (audio file / voice note transcription on demand).

### Changed
- Command `/voice` → `/stt-live` (links to the `pi-stt` package, conveys realtime).
  Subcommands unchanged: `start`, `stop`, `mute`, `unmute`, `settings`, `status`.

## [0.1.0] - 2026-11-18

Initial release of this fork.

### Notes
- Started from a fork of [`pi-voice-realtime`](https://github.com/IgorGuariroba/pi-voice-realtime)
  by [@IgorGuariroba](https://github.com/IgorGuariroba) (MIT).
- Renamed the package to `@ar-llm/pi-stt` and broadened the scope to speech-to-text.
