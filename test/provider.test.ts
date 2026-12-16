/** Provider capability detection and spec resolution (ADR 0006). */
import assert from "node:assert/strict";
import { test } from "node:test";

import { VOICE_MODES } from "../src/modes.ts";
import {
	capsLabel,
	isRealtimeUnsupportedError,
	parseProviderCaps,
	realtimeUnsupportedMessage,
	resolveModeSpec,
	resolveSessionAdaptation,
	startNote,
} from "../src/voice/provider.ts";

test("isRealtimeUnsupportedError matches the gateway rejection only", () => {
	assert.equal(isRealtimeUnsupportedError(new Error("The current model does not support realtime transcription.")), true);
	assert.equal(isRealtimeUnsupportedError(new Error("timed out connecting to voice")), false);
	assert.equal(isRealtimeUnsupportedError(new Error("realtime connection closed (1006)")), false);
});

test("realtimeUnsupportedMessage names the model and the missing endpoint", () => {
	const message = realtimeUnsupportedMessage("qwen/qwen3-asr-1.7b");
	assert.match(message, /qwen\/qwen3-asr-1.7b/);
	assert.match(message, /\/v1\/audio\/transcriptions/);
});

test("realtimeUnsupportedMessage without a model name still reads", () => {
	assert.equal(
		realtimeUnsupportedMessage(""),
		"the model does not support realtime transcription. pi-stt supports only /v1/realtime sessions; batch /v1/audio/transcriptions models are not supported yet.",
	);
});

test("a transcription session is ASR-only, model under audio.input.transcription", () => {
	// The gateway's transcription echo has no top-level `model`.
	const caps = parseProviderCaps({
		type: "transcription",
		audio: { input: { format: { type: "audio/pcm", rate: 16000 }, transcription: { model: "voxtral-mini" } } },
	});
	assert.deepEqual(caps, { kind: "transcription", speaks: false, tools: false, model: "voxtral-mini", inputTranscript: true });
});

test("a realtime session with audio output and tools is a speaking conversation", () => {
	const caps = parseProviderCaps({
		type: "realtime",
		model: "lfm3-omni",
		audio: { input: { format: {} }, output: { format: {} } },
		tools: [{ type: "function", name: "background_agent" }],
	});
	assert.deepEqual(caps, { kind: "conversation", speaks: true, tools: true, model: "lfm3-omni", inputTranscript: false });
});

test("a realtime session without audio output or tools is a text conversation", () => {
	const caps = parseProviderCaps({ type: "realtime", model: "m" });
	assert.deepEqual(caps, { kind: "conversation", speaks: false, tools: false, model: "m", inputTranscript: undefined });
});

test("a conversation echo without the input-transcription field marks it dropped", () => {
	// The pelagic-ai gateway keeps `audio.input` but drops `transcription`:
	// it cannot return the user's words in a conversation session.
	const caps = parseProviderCaps({
		type: "realtime",
		model: "liquid/LFM3-Audio-2B",
		audio: {
			input: { format: { type: "audio/pcm", rate: 24000 }, turn_detection: null },
			output: { format: { type: "audio/pcm", rate: 24000 }, voice: "female" },
		},
	});
	assert.equal(caps.kind, "conversation");
	assert.equal(caps.inputTranscript, false);
});

test("a gateway that echoes no session leaves input transcription unknown", () => {
	assert.equal(parseProviderCaps(undefined).inputTranscript, undefined);
	assert.equal(parseProviderCaps({ object: "realtime.session", model: "m" }).inputTranscript, undefined);
});

test("a transcription echo with audio output is still ASR-only but speaks", () => {
	// The pelagic-ai gateway may echo `audio.output` for an ASR model that
	// can talk back; pi-stt does not use that capability yet.
	const caps = parseProviderCaps({
		type: "transcription",
		audio: { input: { transcription: { model: "bosonai/higgs-audio-v3-stt" } }, output: {} },
	});
	assert.equal(caps.kind, "transcription");
	assert.equal(caps.speaks, true);
	assert.equal(caps.tools, false);
	assert.equal(caps.inputTranscript, true);
	assert.equal(capsLabel(caps), "transcription, speaks");
});

test("an empty tools array is no tools", () => {
	const caps = parseProviderCaps({ type: "realtime", model: "m", tools: [] });
	assert.equal(caps.tools, false);
});

test("a gateway that echoes no type field is conversation", () => {
	const caps = parseProviderCaps({ object: "realtime.session", model: "gpt-realtime" });
	assert.equal(caps.kind, "conversation");
	assert.equal(caps.model, "gpt-realtime");
});

test("junk input falls back to a tool-less conversation", () => {
	assert.equal(parseProviderCaps(null).kind, "conversation");
	assert.equal(parseProviderCaps(undefined).tools, false);
	assert.equal(parseProviderCaps("nope").model, "");
	assert.equal(parseProviderCaps(42).speaks, false);
});

test("capsLabel names the four shapes", () => {
	assert.equal(capsLabel(parseProviderCaps({ type: "transcription" })), "transcription only");
	assert.equal(capsLabel(parseProviderCaps({ type: "transcription", audio: { output: {} } })), "transcription, speaks");
	assert.equal(capsLabel(parseProviderCaps({ type: "realtime", audio: { output: {} } })), "conversation, speaks");
	assert.equal(capsLabel(parseProviderCaps({ type: "realtime" })), "conversation, text");
});

test("resolution: a transcription session never responds and routes unattended as a turn", () => {
	const caps = parseProviderCaps({ type: "transcription" });
	const un = resolveModeSpec(VOICE_MODES.unattended, caps);
	assert.equal(un.clientCommitResponse, false);
	assert.equal(un.userTranscript, "turn");
	assert.equal(un.announcePrompts, false);
	// the mode table stays untouched
	assert.equal(VOICE_MODES.unattended.clientCommitResponse, true);
	assert.equal(VOICE_MODES.unattended.userTranscript, "session");
});

test("resolution: unattended on a transcription echo with audio output stays silent", () => {
	// higgs-audio-v3-stt: the gateway echoes `audio.output`, but pi-stt does
	// not support spoken answers in a transcription session yet, so the
	// commit must not request a response.
	const caps = parseProviderCaps({
		type: "transcription",
		audio: { input: { transcription: { model: "bosonai/higgs-audio-v3-stt" } }, output: {} },
	});
	const un = resolveModeSpec(VOICE_MODES.unattended, caps);
	assert.equal(un.clientCommitResponse, false);
	assert.equal(un.userTranscript, "turn");
});

test("resolution: unattended words become a turn when the echo has no input transcription", () => {
	// higgs-audio-v3-stt conversation echo: `audio.input` present,
	// `transcription` dropped, no `audio.output`. The server only transcribes
	// committed audio in a transcription session, and the model cannot
	// mediate, so the spec resolves like a transcription session and the
	// session is re-requested (the voxtral path).
	const caps = parseProviderCaps({
		type: "realtime",
		model: "bosonai/higgs-audio-v3-stt",
		audio: { input: { format: { type: "audio/pcm", rate: 24000 }, turn_detection: null } },
	});
	const un = resolveModeSpec(VOICE_MODES.unattended, caps);
	assert.equal(un.userTranscript, "turn");
	assert.equal(un.clientCommitResponse, false);
	assert.equal(un.announcePrompts, false);
	// the mode table stays untouched
	assert.equal(VOICE_MODES.unattended.userTranscript, "session");
	assert.equal(VOICE_MODES.unattended.clientCommitResponse, true);
});

test("resolution: unattended on a speaking echo without input transcription stays as is", () => {
	// LFM3: the model hears the audio directly and mediates; the words never
	// arrive as a transcript, so nothing routes as a turn (ADR 0011).
	const caps = parseProviderCaps({
		type: "realtime",
		model: "liquid/LFM3-Audio-2B",
		audio: { input: { format: { type: "audio/pcm", rate: 24000 }, turn_detection: null }, output: { format: {} } },
	});
	assert.equal(resolveModeSpec(VOICE_MODES.unattended, caps), VOICE_MODES.unattended);
});

test("resolution: unattended keeps the session target when the echo has input transcription", () => {
	const caps = parseProviderCaps({
		type: "realtime",
		model: "m",
		audio: { input: { transcription: {} } },
	});
	assert.equal(resolveModeSpec(VOICE_MODES.unattended, caps).userTranscript, "session");
	// an echo without `audio.input` at all leaves the capability unknown
	assert.equal(resolveModeSpec(VOICE_MODES.unattended, parseProviderCaps({ type: "realtime", model: "m" })).userTranscript, "session");
});

test("resolution: dictate on a transcription session keeps the editor target", () => {
	const caps = parseProviderCaps({ type: "transcription" });
	const d = resolveModeSpec(VOICE_MODES.dictate, caps);
	assert.equal(d.userTranscript, "editor");
	assert.equal(d.clientCommitResponse, false);
});

test("resolution: debug on a transcription session keeps the entry target", () => {
	const caps = parseProviderCaps({ type: "transcription" });
	const db = resolveModeSpec(VOICE_MODES.debug, caps);
	assert.equal(db.userTranscript, "entry");
	assert.equal(db.clientCommitResponse, false);
});

test("resolution: debug with a text answer routes the agent transcript to the console entry", () => {
	const caps = parseProviderCaps({ type: "realtime" });
	const db = resolveModeSpec({ ...VOICE_MODES.debug, debug: { responds: true } }, caps);
	assert.equal(db.agentTranscript, "entry");
	// the mode table stays untouched
	assert.equal(VOICE_MODES.debug.agentTranscript, "none");
});

test("resolution: a default debug spec passes through a conversation unchanged", () => {
	const caps = parseProviderCaps({ type: "realtime" });
	assert.equal(resolveModeSpec(VOICE_MODES.debug, caps), VOICE_MODES.debug);
});

test("resolution: a conversation spec passes through unchanged", () => {
	const caps = parseProviderCaps({ type: "realtime" });
	assert.equal(resolveModeSpec(VOICE_MODES.unattended, caps), VOICE_MODES.unattended);
	assert.equal(resolveModeSpec(VOICE_MODES.dictate, caps), VOICE_MODES.dictate);
});

test("adaptation: unattended on a speaking ASR echo warns, without re-request", () => {
	const caps = parseProviderCaps({
		type: "transcription",
		audio: { input: { transcription: { model: "bosonai/higgs-audio-v3-stt" } }, output: {} },
	});
	const a = resolveSessionAdaptation(VOICE_MODES.unattended, caps);
	assert.equal(a?.request, undefined, "no re-request: the commit never asks for a response");
	assert.equal(a?.note?.level, "warning");
	assert.match(a?.note?.message ?? "", /can talk back/);
	assert.match(a?.note?.message ?? "", /does not support spoken answers/);
});

test("adaptation: a speaking ASR echo is silent for modes that never answer", () => {
	const caps = parseProviderCaps({ type: "transcription", audio: { output: {} } });
	assert.equal(resolveSessionAdaptation(VOICE_MODES.dictate, caps), undefined);
	assert.equal(resolveSessionAdaptation(VOICE_MODES.debug, caps), undefined);
});

test("adaptation: unattended on a silent echo without input transcription re-requests a transcription session", () => {
	// higgs-audio-v3-stt conversation echo: `audio.input` present, `transcription`
	// dropped, no `audio.output`. The server only ASRs committed audio in a
	// transcription session, so the session is re-requested (the voxtral
	// path); the text-only re-request would undo it and is not sent.
	const caps = parseProviderCaps({
		type: "realtime",
		model: "bosonai/higgs-audio-v3-stt",
		audio: { input: { format: { type: "audio/pcm", rate: 24000 }, turn_detection: null } },
	});
	const a = resolveSessionAdaptation(VOICE_MODES.unattended, caps);
	assert.deepEqual(a?.request, { sessionType: "transcription", withTools: false, createResponse: false });
	assert.match(a?.log ?? "", /transcription session/);
	assert.equal(a?.note?.level, "info");
	assert.match(a?.note?.message ?? "", /as a turn/);
});

test("adaptation: unattended on a silent conversation echo re-requests text output", () => {
	// A gateway that echoes no `audio.input` at all leaves the input
	// transcription unknown: there is no way to know the session cannot
	// transcribe, so the session stays a conversation with text output.
	const caps = parseProviderCaps({ type: "realtime", model: "bosonai/higgs-audio-v3-stt" });
	const a = resolveSessionAdaptation(VOICE_MODES.unattended, caps);
	assert.deepEqual(a?.request, { outputModalities: ["text"] });
	assert.match(a?.log ?? "", /no audio output/);
	assert.equal(a?.note?.level, "info");
	assert.match(a?.note?.message ?? "", /answers in text only/);
});

test("adaptation: a silent conversation echo is unchanged for non-audio modes", () => {
	const caps = parseProviderCaps({ type: "realtime", model: "m" });
	assert.equal(resolveSessionAdaptation(VOICE_MODES.dictate, caps), undefined, "dictate already asks for text");
	assert.equal(resolveSessionAdaptation(VOICE_MODES.debug, caps), undefined, "debug never speaks");
});

test("adaptation: the transcription re-request does not double-fire for non-unattended modes", () => {
	// The higgs echo (conversation, no audio output, input transcription
	// dropped): dictate's re-request lives in the glue (index.ts) and the
	// adaptation must not issue a second one.
	const caps = parseProviderCaps({
		type: "realtime",
		model: "bosonai/higgs-audio-v3-stt",
		audio: { input: { format: { type: "audio/pcm", rate: 24000 }, turn_detection: null } },
	});
	assert.equal(resolveSessionAdaptation(VOICE_MODES.dictate, caps), undefined);
	assert.equal(resolveSessionAdaptation(VOICE_MODES.debug, caps), undefined);
});

test("adaptation: a speaking conversation echo needs no adaptation", () => {
	const caps = parseProviderCaps({ type: "realtime", audio: { output: {} } });
	assert.equal(resolveSessionAdaptation(VOICE_MODES.unattended, caps), undefined);
});

test("adaptation: a plain ASR echo needs no adaptation", () => {
	const caps = parseProviderCaps({ type: "transcription" });
	assert.equal(resolveSessionAdaptation(VOICE_MODES.unattended, caps), undefined);
});

test("startNote shows mode, model, caps, and the input contract", () => {
	const asr = parseProviderCaps({ type: "transcription", model: "voxtral-mini" });
	assert.equal(
		startNote(VOICE_MODES.unattended, asr),
		"unattended (experimental) · voxtral-mini (transcription only) - no ENTER. f9 mute",
	);
	const conv = parseProviderCaps({ type: "realtime", model: "lfm3-omni", audio: { output: {} }, tools: [{}] });
	assert.equal(
		startNote(VOICE_MODES.unattended, conv),
		"unattended (experimental) · lfm3-omni (conversation, speaks) - no ENTER. f9 mute",
	);
	assert.equal(
		startNote(VOICE_MODES.dictate, conv),
		"dictate · lfm3-omni (conversation, speaks) - ENTER to send. f9 mute",
	);
	assert.equal(
		startNote(VOICE_MODES.debug, asr),
		"debug · voxtral-mini (transcription only) - transcript only. f9 mute",
	);
	assert.equal(
		startNote({ ...VOICE_MODES.debug, debug: { responds: true } }, asr),
		"debug · voxtral-mini (transcription only) - text answers. f9 mute",
	);
});

test("startNote without a model name shows only the caps", () => {
	const caps = parseProviderCaps({ type: "realtime" });
	assert.equal(
		startNote(VOICE_MODES.dictate, caps),
		"dictate · conversation, text - ENTER to send. f9 mute",
	);
});
