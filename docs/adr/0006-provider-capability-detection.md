# ADR 0006 - Provider capability detection through the session echo

**Status:** accepted. Builds on ADR 0005 (mode table) and ADR 0004 (V2
session shape).

## Context

The `/v1/realtime` gateway (llama.cpp) routes every connection by model
capability, not by client request (`tools/server/server-context.cpp`):

- Models with a chat template take the **conversation** path: turns,
  `response.create`, tools, text or audio responses.
- ASR-only models (e.g. Voxtral Realtime) take a **transcription-only**
  path. It accepts `session.update` and
  `input_audio_buffer.append/commit/clear`, and nothing else. Every other
  client event, in particular `response.create`, is rejected with
  `unknown event type`.

The unattended mode of ADR 0005 assumes the first shape: on every commit it
sends `response.create` and expects the voice model to answer or delegate.
Against an ASR-only model the mode cannot work as designed: the model has
no response path at all. The same client must drive both classes, ASR-only
(Voxtral) and conversation (LFM3-Omni), without the user changing anything.

## Decision

Detect the provider class from the server's own session echo, and switch
behavior on it:

- **Source of truth.** `session.created` / `session.updated` echo the
  session the server actually opened: `type: "transcription"` (object
  `realtime.transcription_session`) for ASR-only models, `type: "realtime"`
  for conversation models. `connect()` already awaits `session.updated`, so
  the class is known before the session is announced to the user.
- **Rule.** An explicit `type: "transcription"` means ASR-only; anything
  else (a `realtime` session, or a gateway that echoes no type, e.g. a real
  OpenAI endpoint) is conversation. `audio.output` present means the model
  speaks; a non-empty `tools` array means tools are active.
- **Behavior switch (ASR-only sessions).**
  - `commit` stays: it is what triggers the transcription.
  - `response.create` is never sent. This removes the
    `unknown event type` errors.
  - The unattended user transcript is sent to the pi agent as a turn
    (`sendMessage(..., { triggerTurn: true })`), not as a display-only
    message: the pi text agent is the answerer.
  - Prompts are not announced by voice, and `background_agent` cannot fire
    (the model has no tools).
- **UI.** The detected class is shown in the start notification and in
  `/stt-live status`, e.g.
  `unattended · voxtral-mini (transcription only) - your phrases trigger the agent`.
  The start text is trimmed to one line: mode, model (caps), behavior
  clause, keys.

The detection lives in a pure module (`src/voice/provider.ts`):
`parseProviderCaps(session)` returns `{ kind, speaks, tools, model }`, and
`resolveModeSpec(spec, caps)` returns the spec the runtime actually
executes. The mode table (ADR 0005) stays static data; the resolution is a
data step applied once per session, after connect.

## Consequences

- Positive: one client for both provider classes; no more
  `unknown event type` errors from the client side; the user sees what the
  loaded model can do before speaking.
- Positive: detection needs no config, no extra round trip, and no model
  name matching: the server's own echo is authoritative.
- Negative: behavior now depends on the server's echo. A non-conformant
  gateway (no `type`, no `audio.output`) is treated as a text conversation
  and may still be rejected on `response.create`; the existing error
  notification surfaces it.
- Negative: the mode spec is no longer the single source of behavior for a
  session; it is the default, and the resolved spec (spec x caps) is what
  the runtime executes. Tests must cover the resolution, not only the
  table.
