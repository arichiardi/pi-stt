# ADR 0005 - Data-driven voice session: tables and routers, index as glue

**Status:** accepted. Builds on ADR 0002 and ADR 0004.

## Context

The voice session grew three axes of variation:

- **Session modes** (dictate / unattended / debug): each one changes the
  realtime session shape, the transcript destination, and the delegation
  policy. The behavior lived in `if (mode === ...)` branches scattered over
  `index.ts`, and adding a mode meant touching every branch.
- **UI phases** (starting / listening / muted / speaking / working): the
  label, dot, and colors were duplicated across the widget, the footer
  status, and ad-hoc view assignments; a new phase meant hunting down every
  switch.
- **VAD**: the audio path assumed the gate was the first (and only) stage.
  Noise reduction or volume normalization *before* the VAD is a known future
  need to improve gate reliability, and it had no place to live.

The constraint: no wire-protocol changes, no behavior changes, and the test
suite green at every step. The local pi install is older than the targeted
1.7.0 API, so the typecheck baseline (stale local types) is accepted; the
suite is the source of truth.

## Decision

Move behavior into data-driven modules; `index.ts` becomes glue (session
lifecycle, audio wiring, pi command/event registration).

- **`src/modes.ts` - the mode table.** `VoiceModeSpec` carries the started
  note, the session shape (`outputModalities` / `withTools` /
  `createResponse`), the client commit-response flag, the startup-context
  flag, the transcript target per speaker, the delegation policy with its
  refusal, the prompt-announcement flag, and the command hint. The runtime
  interprets the spec. A new mode is a table entry.
- **`src/ui/` - render from tables.** `phases.ts` holds `PHASES` (label,
  dot, colors) as the single source for both the one-line widget and the
  footer status. `wave.ts` holds the pure meter math. `render.ts` holds the
  pi renderers (delegation markdown, `[USER]`/`[VOICE]` messages, debug mic
  entries). `footer.ts` is deleted.
- **`src/audio/pipeline.ts` - the VAD pipeline.** Capture frames run through
  an ordered list of `PreVadStage` (20 ms PCM16 in and out, optional
  `reset`/`dispose`) before the speech gate. The stage list is empty for
  now; noise reduction or volume normalization will plug in as a data
  change. The scorer is a registry (`ScorerDeps`, injectable; the default
  loads libfvad). The `server` engine is a pass-through.
- **`src/voice/` - the pi routers.** `transcript.ts` routes consolidated
  speech to the destination named on the mode spec (editor / session /
  entry / none). `delegation.ts` is the `DelegationController`: it owns the
  active-call state (idle -> working -> done) and routes `background_agent`
  per spec, with pi/session operations injected. `state.ts` is the view
  reducer: the phase comes from events, with mute and delegation state as
  inputs. `commands.ts` derives the `/stt-live` action list, completions,
  description, and usage hint from the mode table.

## Consequences

- Positive: adding a mode is a table entry; adding a UI phase is a table
  row; adding a pre-VAD stage is a list entry. The routers are unit-tested
  without a live session (fakes for the pi sink, the delegation actions,
  and the scorer deps). `index.ts` shrank from ~1150 lines to ~820 and now
  only wires.
- Positive: the pre-VAD chain is locked in the architecture before the need
  is implemented; the meter and the gate can later see different audio
  (stages transform what the gate scores).
- Negative: the pi API surface (`sendMessage`, `appendEntry`,
  `registerMessageRenderer`, `setEditorText`, ...) is now isolated in
  `voice/transcript.ts` and `ui/render.ts` - a pi upgrade that breaks those
  APIs breaks in two files, but it still breaks.
- Accepted: the local typecheck keeps ~39 stale-type errors (the installed
  pi predates the 1.7.0 APIs); the suite, not the typecheck, gates the work.
