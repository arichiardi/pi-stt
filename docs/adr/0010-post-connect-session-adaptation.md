# ADR 0010 - Post-connect session adaptation

**Status:** accepted. Builds on ADR 0006 (provider capability detection)
and ADR 0005 (data-driven mode table). Per-model behavior on the
pelagic-ai gateway: ADR 0011 (voice model matrix).

## Context

ADR 0006 detects the provider class from the session echo and resolves the
mode spec once per session, after connect. The requested session shape
(output modalities, session type) is sent *before* the echo, so the client
only learns after connect what the gateway actually opened and what the
model can do. When the echo and the mode's assumptions disagree, the
session must be adapted or it fails.

Three mismatches have shown up:

- A conversation echo without the input-transcription field: the gateway
  cannot return the user's words in a conversation session. Dictate
  re-requests a transcription session (the first, un-documented
  adaptation); unattended routes the user's words as an agent turn, since
  the voice model cannot run the conversation (before, the words were a
  visible message only and nothing acted on them).
- A conversation echo without `audio.output`: the model cannot generate
  audio, yet the default `output_modalities` is `["audio"]`, so every
  `response.create` fails with "the model cannot generate audio"
  (observed with bosonai/higgs-audio-v3-stt on pelagic-ai).
- A transcription echo with `audio.output`: the model can talk back, but
  pi-stt does not support spoken answers in an ASR session yet.

## Decision

The adaptation is a data step. `resolveSessionAdaptation(spec, caps)` in
`src/voice/provider.ts` returns the decision - a follow-up
`session.update` override, a log line, and a user notification - or
`undefined`. index.ts stays glue: it applies the side effects
(`updateSession`, `log`, `notify`). Modes that never respond by voice
(dictate, debug) are exempt: their session shape already asks for what the
model can do. The degraded conversation session also adjusts the unattended
spec in `resolveModeSpec`: the user's transcript routes to the agent as a
turn (`userTranscript: "turn"`), the hands-free path a transcription
session already uses.

- A conversation echo without `audio.output` re-requests the session with
  `output_modalities: ["text"]`. The model answers in text (routed as a
  `[VOICE]` message), or stays silent; the error is gone.
- A transcription echo with `audio.output` warns (unattended, the only
  mode that expects a response): the spoken-answer capability is ignored,
  the transcript reaches the agent as a turn. Supporting the model talking
  back in an ASR session is deliberately out of scope.
- `speaks` is reported independently of the session kind, per ADR 0006's
  rule ("audio.output present means the model speaks"); the old
  conversation gate contradicted the rule and hid mismatch 3.

## Consequences

- Positive: the decision is unit-testable data; the echo matrix is covered
  without a live gateway.
- Positive: one client for gateways that under- or over-report capability;
  the user is told when a capability is dropped.
- Negative: the session may receive two `session.update` messages; the
  gateway must honor the second (the pre-existing dictate fallback already
  relies on this).
- Negative: the talk-back warning is scoped to unattended by `spec.id`. A
  future mode that answers by voice in a transcription session must widen
  the scope (that is the follow-up "speak side" work).
- Open: if the gateway echoes the input-transcription field (or opens a
  transcription session) for higgs-audio-v3-stt, mismatches 1 and 2 stop
  firing for that model; the adaptations are generic and stay.
