# ADR 0012 - Converge transcribe-only models to the transcription session

**Status:** accepted. Records the llama.cpp `/v1/realtime` protocol
discovery behind the higgs unattended fix, and decides the convergence.
Builds on ADR 0006 (provider capability detection) and ADR 0010
(post-connect session adaptation); per-model map: ADR 0011.

## Reference implementation

The pelagic-ai gateway (`https://ai.albaforge.com/api/v1`) is built on
the llama.cpp realtime server, `tools/server/server-realtime.cpp`. The
local clone at `~/git/llama.cpp` is the reference implementation for the
protocol. This ADR was written against:

- HEAD `c4b6890f8` (master, 2026-12-16) - the tree explored
- `8ca4060b7` - "server : add realtime conversation and transcription on
  /v1/realtime (#31269)" - introduced the two session types
- `fc504f91d` - "mtmd: support higgs v3 STT and vibevoice-ASR (#32329)" -
  the higgs ASR prompt preset
- `48a32194e` - "server: fix transcription prompt for v1/realtime
  (#32507)"

The reference can change in the future: when the gateway or a model
behaves differently, re-probe the facts below against the gateway's
llama.cpp commit before changing the adaptations (a `PI_STT_DEBUG`
session start records the session echo and the caps line for that).

## Discovery: protocol facts

1. **A conversation echo never carries input transcription.**
   `session_json()` adds `audio.input.transcription` only to a
   `type: "transcription"` session; a `type: "realtime"` echo carries
   `{format, turn_detection: null}` under `audio.input` for every
   model. The input-transcription field is not a capability signal:
   `inputTranscript === false` holds for every conversation session on
   this server, speaking or not. The discriminator between a
   transcribe-only model (higgs) and an omni model (LFM3) is
   `audio.output` in the echo (the `speaks` capability).
2. **Committed audio is transcribed only in a transcription session.**
   `on_commit()` runs the model's ASR prompt preset on the committed
   buffer and emits
   `conversation.item.input_audio_transcription.{delta,completed}` only
   when `type == "transcription"`. In a conversation session the commit
   only closes the user item; the only transcript source is the model's
   reply to `response.create`. For a transcribe-only model that reply is
   a verbatim echo of the speech. Live evidence (2026-12-16, higgs
   unattended, conversation session): four commits, zero
   input-transcription events, two empty replies, two verbatim echoes.
   This refutes ADR 0011's earlier claim that "higgs transcribes in a
   conversation session": what came back was the model's echo in the
   assistant transcript, not an input transcription.
3. **The session type is mutable once, before any slot content.**
   `on_session_update()` accepts a `type` change between `"realtime"`
   and `"transcription"` while nothing has been appended; after the
   first audio or message it answers "the session type cannot change
   after the first audio or message". The first
   `input_audio_buffer.append` (or user item) fixes the type. A
   post-connect `session.update` sent before the recorder starts is
   honored - the same mechanism the pre-existing dictate fallback
   (ADR 0010) already relies on.
4. **A transcription session never responds to `response.create`.**
   `on_response_create()` answers "response.create: not supported in a
   transcription session". The commit itself triggers a text-only
   generation with the model's ASR prompt; there are no tools. A client
   that kept requesting a response after the switch would surface an
   error event on every commit, so the spec must drop the commit
   response as part of the convergence.
5. **The server does not route by capability.** Every connection opens
   `type: "realtime"`; the gateway's "ASR-only models open a
   transcription session" (voxtral) is a gateway-side patch. higgs is
   misrouted to a conversation session.
6. **Developer items are rejected.** `conversation.item.create` accepts
   only user messages and function call outputs; a `role: "developer"`
   item errors. pi-stt's `startItem`/`developerItem` is unused and must
   stay unused on this server.

## Decision

Converge a transcribe-only model to the transcription session - the
voxtral path - instead of adapting the conversation session:

- Signal: conversation echo + no `audio.output` (`!speaks`) + no input
  transcription + mode `unattended` (the only mode that expects a
  response). The `inputTranscript === false` conjunction is defensive:
  if a future gateway version advertises input transcription in a
  conversation session, the adaptation stands down and the model's
  conversation behavior takes over.
- Effect: a post-connect `session.update` with
  `session.type: "transcription"` (sent before the first audio, fact 3),
  the unattended spec resolved like a transcription session (no
  response on commit, fact 4; no prompt announcements; the user
  transcript routes to the agent as a turn), and the text-only
  re-request of ADR 0010 suppressed for this case - it would carry
  `type: "realtime"` and undo the switch.
- A speaking model without input transcription (LFM3) keeps the
  conversation: it hears the audio directly and mediates (ADR 0011).

This replaces ADR 0010's "degraded conversation" adaptation (stay in the
conversation, route the user transcript as a turn) with the
convergence. The old adaptation was unreachable in practice: fact 2
means a conversation session never emits the user transcript it routed.

## Consequences

- higgs unattended behaves like voxtral unattended: every committed
  turn is ASR'd server-side and the words become a pi agent turn
  (`triggerTurn`, or `steer` when the agent is busy).
- The higgs row of ADR 0011 converges on voxtral client-side. If the
  gateway patch fixes the higgs routing, the first echo is already
  `transcription` and the adaptation stops firing (ADR 0011
  Consequences, unchanged).
- The re-request depends on fact 3 holding in the gateway's build; the
  `session.updated` echo of the second update is recorded in the debug
  log for re-probing.
- Live audible verification pending: restart the voice session,
  `/stt-live unattended`, speak a phrase; expect
  `send input_audio_buffer.commit` without `send response.create`, then
  `transcript user=...` and `turn len=...` in the `PI_STT_DEBUG` log.
