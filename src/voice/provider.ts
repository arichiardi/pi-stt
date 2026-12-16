/**
 * Provider capabilities, detected from the gateway's session echo (ADR 0006).
 *
 * The `/v1/realtime` gateway routes each connection by model capability:
 * ASR-only models open a `transcription` session that cannot respond;
 * conversation models open a `realtime` session with turns and tools.
 * The server's own `session.created` / `session.updated` echo is the source
 * of truth, and `connect()` already awaits `session.updated`.
 */

import { modeRespondsAudio, type VoiceModeSpec } from "../modes.ts";
import type { SessionUpdateOptions } from "../realtime.ts";

/** The session class the gateway opened for the loaded model. */
export type ProviderKind = "transcription" | "conversation";

export interface ProviderCaps {
	kind: ProviderKind;
	/** The model returns audio (the session has `audio.output`). */
	speaks: boolean;
	/** The model can call tools (the session has non-empty `tools`). */
	tools: boolean;
	/** Model name from the session echo ("" when the gateway omits it). */
	model: string;
	/**
	 * The session transcribes the user's input: `true`/`false` when the
	 * gateway echoes `audio.input` (it either kept or dropped the
	 * `transcription` field), `undefined` when the gateway echoes no
	 * session at all (unknown).
	 */
	inputTranscript: boolean | undefined;
}

/**
 * Parse the provider class from the session echo payload
 * (`session.created` / `session.updated` -> `session`).
 * An explicit `type: "transcription"` means ASR-only; anything else
 * (a `realtime` session, or a gateway that echoes no type) is
 * conversation.
 *
 * The `speaks` capability is deliberately independent of the session kind:
 * a gateway may echo `audio.output` in a `transcription` session (e.g.
 * higgs-audio-v3-stt on pelagic-ai). pi-stt does not use that capability
 * yet; the flag surfaces it so the user is warned (the model can talk back,
 * but that is not supported).
 */
export function parseProviderCaps(session: unknown): ProviderCaps {
	const s = (typeof session === "object" && session !== null ? session : {}) as Record<string, any>;
	const kind: ProviderKind = s.type === "transcription" ? "transcription" : "conversation";
	const hasTools = Array.isArray(s.tools) && s.tools.length > 0;
	// The transcription echo names the model under audio.input.transcription,
	// the conversation echo under `model`.
	const model = s.model ?? s.audio?.input?.transcription?.model;
	// A gateway that drops the input-transcription field cannot return the
	// user's words in a conversation session; only a known absence counts
	// (no echo at all leaves the capability unknown).
	const input = s.audio?.input;
	const inputTranscript: boolean | undefined = input ? Boolean(input.transcription) : undefined;
	return {
		kind,
		speaks: Boolean(s.audio?.output),
		tools: kind === "conversation" && hasTools,
		model: typeof model === "string" ? model : "",
		inputTranscript,
	};
}

/** Short user-facing label for the detected capabilities. */
export function capsLabel(caps: ProviderCaps): string {
	if (caps.kind === "transcription")
		return caps.speaks ? "transcription, speaks" : "transcription only";
	return caps.speaks ? "conversation, speaks" : "conversation, text";
}

/**
 * Resolve a mode spec against the detected provider class.
 * A transcription-only model cannot respond or call tools:
 * - the commit no longer requests a response (the commit itself
 *   triggers the transcription);
 * - the unattended user transcript routes to the pi agent as a turn;
 * - prompts are not announced by voice.
 * Debug text-only answers route the model reply to the console entry.
 * All other conversation specs pass through unchanged (same object).
 */
export function resolveModeSpec(spec: VoiceModeSpec, caps: ProviderCaps): VoiceModeSpec {
	if (caps.kind !== "transcription") {
		// Debug with a text-only answer routes the model reply to the console
		// entry instead of dropping it.
		if (spec.id === "debug" && spec.debug?.responds) {
			return { ...spec, agentTranscript: "entry" };
		}
		// A conversation session without input transcription cannot run the
		// voice model as the unattended responder (ADR 0010): the user's words
		// become the agent turn themselves, the hands-free path a
		// transcription session already uses.
		if (spec.id === "unattended" && caps.inputTranscript === false) {
			return { ...spec, userTranscript: "turn" };
		}
		return spec;
	}
	return {
		...spec,
		clientCommitResponse: false,
		userTranscript: spec.userTranscript === "session" ? "turn" : spec.userTranscript,
		announcePrompts: false,
	};
}

/**
 * A post-connect adaptation: the session echo revealed a capability the mode
 * assumed differently. The decision is data; the glue in index.ts applies the
 * side effects (re-request, log, notify).
 */
export interface SessionAdaptation {
	/** Overrides for a follow-up `session.update`, or undefined: no re-request. */
	request?: SessionUpdateOptions;
	/** One-line debug log: what changed and why. */
	log: string;
	/** User notification, or undefined when the adaptation is silent. */
	note?: { level: "info" | "warning"; message: string };
}

/**
 * Decide the post-connect adaptation for a mode spec against the detected
 * provider caps (ADR 0010). Modes that never respond by voice (dictate,
 * debug) need no adaptation: their session shape already asks for what the
 * model can do.
 *
 * - A transcription echo with `audio.output` (the model can talk back):
 *   pi-stt does not support spoken answers in an ASR session yet, so
 *   unattended warns; the transcript stays the only output.
 * - A conversation echo without `audio.output` (the model cannot speak):
 *   the default `output_modalities` ["audio"] would fail every
 *   `response.create` ("the model cannot generate audio"), so the session
 *   is re-requested with text-only output; the model answers in text, if
 *   at all.
 */
export function resolveSessionAdaptation(
	spec: VoiceModeSpec,
	caps: ProviderCaps,
): SessionAdaptation | undefined {
	if (caps.kind === "transcription" && caps.speaks && spec.id === "unattended") {
		return {
			log: "unattended: echo has audio output in a transcription session; spoken answers are not supported yet",
			note: {
				level: "warning",
				message: `unattended: ${caps.model || "this model"} can talk back, but pi-stt does not support spoken answers in a transcription session yet. Your words reach the agent as text only.`,
			},
		};
	}
	if (caps.kind === "conversation" && !caps.speaks && modeRespondsAudio(spec)) {
		return {
			request: { outputModalities: ["text"] },
			log: `${spec.id}: no audio output in the echo; re-requested a text-only session`,
			note: {
				level: "info",
				message: `the echo has no audio output for ${caps.model || "this model"}; the model answers in text only.`,
			},
		};
	}
	return undefined;
}

/**
 * Connect-time capability rejection: the gateway refused to open a realtime
 * session for the loaded model. The model is exposed only through the batch
 * `/v1/audio/transcriptions` endpoint, which pi-stt does not drive yet.
 */
const NO_REALTIME_RE = /does not support realtime/i;

/** True when a connect error is the gateway rejecting a non-realtime model. */
export function isRealtimeUnsupportedError(error: Error): boolean {
	return NO_REALTIME_RE.test(error.message);
}

/** User-facing connect message for a model with no realtime path. */
export function realtimeUnsupportedMessage(model: string): string {
	return `${model || "the model"} does not support realtime transcription. pi-stt supports only /v1/realtime sessions; batch /v1/audio/transcriptions models are not supported yet.`;
}

/**
 * One-line start notification: mode, model (caps), input contract, keys.
 */
export function startNote(spec: VoiceModeSpec, caps: ProviderCaps): string {
	const who = caps.model ? `${caps.model} (${capsLabel(caps)})` : capsLabel(caps);
	const mode = spec.experimental ? `${spec.id} (experimental)` : spec.id;
	const clause = spec.id === "dictate" ? "ENTER to send" : spec.id === "debug" ? (spec.debug?.responds ? "text answers" : "transcript only") : "no ENTER";
	return `${mode} · ${who} - ${clause}. f9 mute`;
}
