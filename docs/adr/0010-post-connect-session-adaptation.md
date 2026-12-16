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
  adaptation); unattended re-requests one too when the model cannot speak
  (higgs, ADR 0012): the server only transcribes committed audio in a
  transcription session, and a model without audio output can only echo
  the words back as a reply (before the adaptation, the words reached no
  one - or came back as the model's verbatim echo, not as a turn).
- A conversation echo without `audio.output`: the model cannot generate
  audio, yet the default `output_modalities` is `["audio"]`, so every
  `response.create` fails with "the model cannot generate audio"
  (observed with bosonai/higgs-audio-v3-stt on pelagic-ai).
- A transcription echo with `audio.output`: the model can talk back, but
  pi-stt does not support spoken answers in an ASR session yet.

The server protocol fixes the session type after the first audio or
  message (`server-realtime.cpp`: "the session type cannot change after
  the first audio or message"), so every adaptation's `session.update`
  goes out after connect but before the recorder starts.

## Decision

The adaptation is a data step. `resolveSessionAdaptation(spec, caps)` in
`src/voice/provider.ts` returns the decision - a follow-up
`session.update` override, a log line, and a user notification - or
`undefined`. index.ts stays glue: it applies the side effects
(`updateSession`, `log`, `notify`). Modes that never respond by voice
(dictate, debug) are exempt: their session shape already asks for what the
model can do. A degraded conversation session (no input transcription,
model cannot speak) also adjusts the unattended spec in
`resolveModeSpec` like a transcription session does: the commit no longer
requests a response, prompts are not announced, and the user's transcript
routes to the agent as a turn (`userTranscript: "turn"`), the hands-free
path a transcription session already uses. ADR 0012 replaces this ADR's
earlier degraded-conversation adaptation (stay in the conversation, route
the words as a turn): that path was unreachable, because the server never
emits the user transcript in a conversation session.

- A conversation echo without input transcription and without
  `audio.output` (higgs) re-requests the session with
  `session.type: "transcription"` - the voxtral path (ADR 0012). The
  server then ASRs every committed turn with the model's own ASR prompt
  and emits `conversation.item.input_audio_transcription.completed`; the
  words reach the agent as a turn. This case is checked before the
  text-only one below: a follow-up `output_modalities: ["text"]`
  re-request would carry `type: "realtime"` and undo the switch.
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
- The server never puts the input-transcription field in a conversation
  echo (it exists only in a `transcription`-type session), so
  `inputTranscript === false` is true for every conversation session on
  this server: the split between "re-request transcription" (higgs) and
  "keep the conversation, the model mediates" (LFM3) is `speaks`, and the
  `inputTranscript === false` conjunction stands down if a future gateway
  version does advertise input transcription in a conversation session.
