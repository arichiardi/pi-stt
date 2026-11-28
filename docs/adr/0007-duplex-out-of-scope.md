# ADR 0007 - Full-duplex models are out of scope

**Status:** accepted. Follows ADR 0006 (provider capability detection).

## Context

The gateway recognizes a third model class: **full duplex** (the Moshi
family: Kyutai Moshi, Hibiki). A model is duplex when it streams audio in
and generates Moshi-type audio out. The source states it in one line
(`tools/mtmd/mtmd-helper.cpp`):

```cpp
cap.audio_duplex = cap.audio_stream && gen_audio_type == MTMD_GEN_AUDIO_TYPE_MOSHI;
```

Duplex is a different session shape, not a setting:

- There are no turns. `commit` and `response.create` are rejected
  ("the model answers while it listens").
- There is no text input. `conversation.item.create` is rejected ("the model
  only takes audio").
- The first audio opens a response that runs until `response.cancel`; the
  model talks and listens at the same time, outputting audio and text.
- The voice model is the agent: there are no tools, so
  `background_agent` delegation cannot exist.

The duplex class is also not detectable from the session echo: the
conversation `session_json()` carries no duplex flag, and `/props` exposes
none.

## Decision

Full-duplex support is out of scope for now. The client keeps the
turn-based behavior of ADR 0006. Against a duplex model this degrades
gracefully but noisily: audio flows and the model answers, while every VAD
commit and every `response.create` produces an error event. No attempt is
made to guess the class at runtime, because it cannot be read from the
handshake.

When a duplex model is actually used (Hibiki), the duplex shape gets its
own design: never commit, map interruption to `response.cancel`, route the
user transcript as display-only (the voice model answers, not the pi
agent), and a dedicated mode spec.

## Consequences

- Positive: scope stays on the two provider classes in real use (ASR-only
  and conversation); no speculative code for a class that cannot be
  detected from the handshake.
- Negative: a duplex session emits per-utterance error notifications until
  the dedicated design lands. This is documented here so the noise is
  recognized, not debugged.
