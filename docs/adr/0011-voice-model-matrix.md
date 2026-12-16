# ADR 0011 - Voice model matrix: per-model behavior on the pelagic-ai gateway

**Status:** accepted. Records the decisions behind ADR 0010 (post-connect
session adaptation) and ADR 0012 (converging transcribe-only models to
the transcription session) against the concrete models of the
pelagic-ai gateway (`https://ai.albaforge.com/api/v1`), a llama.cpp-based
`/v1/realtime` gateway that routes every connection by model capability
(ADR 0006).

## Context

ADR 0006 and ADR 0010 adapt from the session echo, never from the model
name. Operators still need the per-model map: what a model is, what the
gateway actually returns, and what unattended does with the user's words.
This ADR is that map for the three models in use.

Model ids are public ids: the voxtral and LFM3 rows come from the
pelagic-infra llama-swap fragments (`mistralai/voxtral-mini-4B-realtime`,
`liquid/LFM3-Audio-2B`); the higgs row comes from `stt.json`
(`bosonai/higgs-audio-v3-stt`, hosted on pelagic-ai, not in the local
llama-swap).

Evidence per row: voxtral from a live session (2026-11-28, `PI_STT_DEBUG`
log) and ADR 0006; higgs from live unattended sessions (2026-12-16): the
start note showed `conversation, text`, `response.create` with audio output
failed with "the model cannot generate audio", the echo dropped the
input-transcription field, and committed turns came back only as the
model's verbatim echo in the assistant transcript (no
`input_audio_transcription.completed` event - the server only ASRs
committed audio in a transcription session); LFM3 from the ADR 0006-era
live observation (conversation session with `audio.output`, dropped
input-transcription field; ASR in a transcription session with a "Perform
ASR" prompt) and the llama-swap description ("audio in, text+speech out,
18 languages").

## The matrix

| model | type of model | transcription | voice back | pi turns (unattended) |
|---|---|---|---|---|
| `mistralai/voxtral-mini-4B-realtime` | ASR-only (realtime ASR); the gateway opens a **transcription** session | yes - every committed turn | no | yes - the words become an agent turn (the ADR 0006 path) |
| `bosonai/higgs-audio-v3-stt` | ASR-only (STT); the gateway opens a **conversation** session (a misrouting) | no in the conversation session - the server never ASRs committed audio there; the model's reply is a verbatim echo of the words; yes in a transcription session | no - the echo has no `audio.output` | yes - the adaptation re-requests a transcription session (ADR 0012), the voxtral path: every committed turn is transcribed and the words become an agent turn |
| `liquid/LFM3-Audio-2B` | omni: audio in, text + speech out; the gateway opens a **conversation** session | no in the conversation session (the echo drops the field; the model hears the audio directly); yes in a transcription session (the dictate fallback) | yes - the echo carries `audio.output` | no - the user's words never arrive as a transcript, so nothing routes as a turn; the model mediates (spoken reply, `background_agent` delegation) |

Column meanings:

- **transcription** - the user's words come back to pi as a
  `user_transcript` event in the session the mode actually opens.
- **voice back** - the model can answer with audio in that session.
- **pi turns** - the user's words become a pi agent turn
  (`triggerTurn`) in unattended mode.

## Decisions (this matrix is what they implement)

1. **The session kind, not the model name, decides behavior** (ADR 0006);
   `speaks` is reported independently of the session kind, per ADR 0006's
   rule that `audio.output` present means the model speaks (2c2ae11).
2. **A conversation echo without `audio.output`** (higgs) re-requests the
   session with `output_modalities: ["text"]`, so `response.create` does
   not fail (9531ec7).
3. **A transcription echo with `audio.output`** warns that spoken answers
   in an ASR session are not supported yet; the commit never requests a
   response (b6b5dd4).
4. **A conversation echo without input transcription on a model that
   cannot speak** (higgs) re-requests the session as a transcription
   session (ADR 0012), the voxtral path: the server ASRs every committed
   turn and the words become an agent turn. In a conversation session the
   server never transcribes the input, and a model without audio output
   can only echo the words back as a reply - before the adaptation the
   words reached no one. For LFM3 (a speaking model) the rule stays
   inert: it mediates in the conversation, and the words never arrive as
   a transcript.

## Consequences

- The input-transcription field in the echo is not a capability signal:
  the server (llama.cpp `/v1/realtime`) never puts it in a conversation
  echo, only in a `transcription`-type session. The adaptations react to
  the session kind and `speaks`, and the warnings describe the session
  shape, not a claim about the model.
- If the gateway routes higgs to a transcription session, its row
  converges on voxtral and the higgs-specific adaptations stop firing.
- If the gateway starts returning input transcription in LFM3
  conversation sessions, the words would arrive as a visible `[USER]`
  message (the unattended flip is gated on `!speaks`, so nothing routes
  as a turn) while the model mediates; the scope of ADR 0012 must be
  revisited then.
- The matrix is a snapshot: re-probe a row when the gateway or a model
  changes (a `PI_STT_DEBUG` session start records the echo and the caps
  line for the row).
