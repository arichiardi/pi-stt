# ADR 0011 - Voice model matrix: per-model behavior on the pelagic-ai gateway

**Status:** accepted. Records the decisions behind ADR 0010 (post-connect
session adaptation) against the concrete models of the pelagic-ai gateway
(`https://ai.albaforge.com/api/v1`), a llama.cpp-based `/v1/realtime`
gateway that routes every connection by model capability (ADR 0006).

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
log) and ADR 0006; higgs from a live unattended session (2026-12-16): the
start note showed `conversation, text`, `response.create` with audio output
failed with "the model cannot generate audio", the echo dropped the
input-transcription field, and the user's transcript still came back to pi;
LFM3 from the ADR 0006-era live observation (conversation session with
`audio.output`, dropped input-transcription field; ASR in a transcription
session with a "Perform ASR" prompt) and the llama-swap description
("audio in, text+speech out, 18 languages").

## The matrix

| model | type of model | transcription | voice back | pi turns (unattended) |
|---|---|---|---|---|
| `mistralai/voxtral-mini-4B-realtime` | ASR-only (realtime ASR); the gateway opens a **transcription** session | yes - every committed turn | no | yes - the words become an agent turn (the ADR 0006 path) |
| `bosonai/higgs-audio-v3-stt` | ASR-only (STT); the gateway opens a **conversation** session (a misrouting) | yes in the conversation session, although the echo drops the input-transcription field | no - `response.create` with audio output is rejected ("the model cannot generate audio"); pi-stt re-requests text output | yes - the degraded conversation session routes the words as an agent turn (ADR 0010); before that fix the words reached no one |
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
4. **A conversation echo without input transcription** (higgs) routes the
   unattended user transcript as an agent turn (51002b4). This is what
   makes higgs usable: it transcribes but cannot mediate. For LFM3 the
   rule is armed but inert - the words never arrive, so nothing double-
   fires while the model mediates.

## Consequences

- The input-transcription field in the echo is not reliable: higgs
  transcribes in a conversation session although the echo says it will
  not. The adaptations react to what actually happens (a turn only fires
  when a transcript event arrives), and the warnings describe the session
  shape, not a claim about the model.
- If the gateway routes higgs to a transcription session, its row
  converges on voxtral and the higgs-specific adaptations stop firing.
- If the gateway starts returning input transcription in LFM3
  conversation sessions, LFM3 unattended words would both start a turn
  and be mediated by the model; the turn-routing scope of 51002b4 must
  be revisited then.
- The matrix is a snapshot: re-probe a row when the gateway or a model
  changes (a `PI_STT_DEBUG` session start records the echo and the caps
  line for the row).
