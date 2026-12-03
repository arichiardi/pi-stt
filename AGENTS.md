# AGENTS.md

Guidance for agents (and humans) working in this repo.

## What this is

A pi-coding-agent extension that adds live voice input (`/stt-live`):
dictation, an experimental unattended mode, and a debug link-test.
TypeScript run directly by Node 24 type-stripping — **no build step**.
Linux only on the active path (pactl/pipewire for audio).

```bash
npm test        # node --test "test/**/*.test.ts" — the single source of truth
```

The local pi install may be older than the targeted API; when `tsc` and the
suite disagree, the suite is the source of truth. Pre-existing type errors
exist across `src/` and `test/` (stale local pi types) — do not "fix" them
as drive-by changes.

## Architecture invariants

- **`index.ts` is glue** (session lifecycle, audio wiring, command/event
  registration). Behavior lives in data-driven modules (ADR 0005): the mode
  table in `src/modes.ts`, phases/colors in `src/ui/`, transcript routing in
  `src/voice/`. A new mode is a table entry, not a branch.
- **Pre-VAD pipeline boundary** (ADR 0008, `src/audio/pipeline.ts`):
  - `PreVadStage` = audio **transformation** (echo cancellation, noise
    suppression, normalization). One concern per stage, same-shaped frame in
    and out, `reset`/`dispose` at session boundaries. The stage list is data.
  - `SpeechGate` = turn-boundary **decisions** (onset, hangover, pre-roll,
    plus signal-based decisions like the noise-floor gate). It never modifies
    audio bytes.
  - Scorers (fvad/rms) classify frames inside the gate; they are not stages.
  - Put audio processing in stages and boundary logic in the gate. When a
    change is unsure which side it belongs on, read ADR 0008 first.
- **Domain functions are pure** and return immutable data; side effects stay
  at the boundaries (socket, files, pi API calls).
- **Provider capabilities come from the session echo**, never from model-name
  matching (ADR 0006). `resolveModeSpec(spec, caps)` is where spec meets caps.

## Where things go

- New audio transformation → `PreVadStage` + registration in `index.ts`
  (a stage changes what the provider hears: test it and verify it audibly).
- New boundary/VAD behavior → `SpeechGate` (or the scorer), with unit tests
  using the injected `scriptedScorer` pattern in `test/vad.test.ts`.
- New mode → `VOICE_MODES` entry in `src/modes.ts` + tests in
  `test/modes.test.ts`.
- Significant design decisions → new ADR in `docs/adr/` (next number: 0009).

## Testing rules

- Every pure function gets unit tests, at least a smoke test.
- Audio and realtime-protocol changes need a note on how they were verified
  audibly; simulated tests do not prove audible audio (CONTRIBUTING.md).
- `test/integration.test.ts` runs the full session against a fake socket;
  `debugEnv()` isolates config under `PI_STT_AGENT_DIR`.
- WASM is never loaded in tests; the scorer is injected.

## Operations

- Config: `~/.config/pi/agent/ar-llm/stt.json` (per-provider entries);
  credentials in the pi `auth.json`. Tests redirect both via
  `PI_STT_AGENT_DIR`.
- Debug log: `PI_STT_DEBUG=1` (or `PI_STT_DEBUG_LOG=/path`) writes
  lifecycle, VAD heartbeat (`level/floor/gate`), and socket events to
  `<tmpdir>/ar-llm/pi-stt.log`. The log is file-only; console output
  corrupts the pi TUI.
- `git commit` style: imperative subject, capitalized, no type
  prefix, no trailing punctuation, max 50 chars. The body (72-char
  wrap) explains why the change was made, not which files changed.
