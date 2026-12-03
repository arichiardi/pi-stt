# ADR 0008 - Pre-VAD pipeline: transform stages, one concern each

**Status:** accepted. Formalizes the slot introduced by ADR 0005
(`src/audio/pipeline.ts`), which named noise reduction and volume
normalization as a future need "with no place to live". This is the shape
of that place, and the rule for what belongs where.

## Context

Capture frames (20 ms, PCM16LE mono, 24 kHz) feed the speech gate, which
decides turn boundaries (onset / hangover / pre-roll) from a scorer
(fvad WASM primary, RMS fallback). The gate's reliability depends on what
the audio looks like when it arrives:

- A quiet mic (noise ~1e-4 RMS) makes the scorer mislabel noise as speech;
  the near-silent turns that get committed are then hallucinated into
  phrases by small ASR models.
- Real-world capture often needs echo cancellation, noise suppression, or
  gain normalization before any boundary decision makes sense.

Those needs are *audio transformations*: they change the bytes. The
boundary decision is *not* a transformation: it decides when a turn starts
and ends without touching the bytes. Mixing the two concerns in one module
made the audio path hard to extend and hard to test.

The constraints: no wire-protocol changes; forwarded audio stays
byte-identical unless a stage is present; failure of any piece degrades
open (audio keeps flowing, session never locks the mic); session
boundaries clean up all state.

## Decision

`createVadPipeline(cfg, stages, deps, onWarn)` in `src/audio/pipeline.ts`
is the single owner of the pre-VAD path, with a hard boundary between its
two kinds of parts:

- **Stages transform audio.** A `PreVadStage` takes one 20 ms frame and
  returns one of the same shape. Each stage does exactly one thing
  (echo cancellation, noise suppression, gain normalization). Stages may
  be stateful; `reset()` and `dispose()` cover session boundaries. The
  stage list is data: adding a stage is a data change at the pipeline
  construction site (`index.ts`), not a rewrite of the audio path. The
  pipeline label surfaces active stages in start logs.
- **The gate decides boundaries.** `SpeechGate` owns onset, hangover,
  pre-roll, and the `speechStarted` / `speechEnded` events. It may use
  additional *signals* for its decisions (today: frame level against an
  adaptive noise floor — the 20th percentile of recent non-speech frames x 3
  — and an absolute minimum-signal level, so a scorer that pins "voiced" on
  sustained noise cannot hold a turn open), but it never modifies audio
  bytes. Frames the gate forwards are byte-identical to what the stages
  emitted.
- **Order is fixed:** stages run in list order, then the gate. Stages see
  the raw capture; the gate sees the processed frames.
- **Engine selection is orthogonal to both.** The `server` engine is a
  pass-through (no scorer, no events; the provider's VAD owns the turn).
  The client engines (fvad / rms) are scorers *inside* the gate, not
  stages: a scorer classifies frames, a stage rewrites them.

## Consequences

- Positive: audio improvements are additive and isolated; unit tests
  inject stages and scorers through `deps` with no WASM or system
  binaries, the same way the scorer is already injected.
- Positive: the gate stays a small state machine; boundary logic and
  audio processing evolve independently.
- Negative: a stage changes what the provider *hears* (forwarded audio is
  processed, not just scored), so every new stage is a behavior change for
  all modes and must ship with tests and a note on how it was verified
  audibly (see CONTRIBUTING.md).
- Negative: the stage list is not config-driven yet (hardcoded `[]` in
  `index.ts`); enabling, say, gain normalization is a code change, not an
  `stt.json` entry. Revisit when a first stage lands.
