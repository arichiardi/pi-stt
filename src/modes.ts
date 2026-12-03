/**
 * Voice session modes, as data.
 *
 * A mode is a table entry (`VOICE_MODES`); the runtime interprets the spec.
 * Adding a mode means adding an entry here, not a branch in index.ts.
 *
 * - `dictate` (default): voice typing. The user transcript is appended to the
 *   editor; ENTER submits it as a normal turn. The voice model is a silent
 *   listener (no tools, no audio, no response).
 * - `unattended` (experimental): the user transcript reaches the pi agent
 *   without ENTER (as a turn on ASR-only providers, as a visible session
 *   message on conversation providers); the voice model keeps the backend
 *   prompt and can delegate work.
 * - `debug`: test the voice link. The user transcript prints as a mic line in
 *   the console; nothing reaches the pi session.
 */

import { buildInstructions, type SessionUpdateOptions } from "./realtime.ts";
import { START_INSTRUCTIONS, backendPrompt } from "./prompts.ts";

export type VoiceMode = "dictate" | "unattended" | "debug";
export const VOICE_MODE_IDS: readonly VoiceMode[] = ["dictate", "unattended", "debug"];
/** Default mode for a bare `/stt-live` / `/stt-live start`. */
export const DEFAULT_VOICE_MODE: VoiceMode = "dictate";

/** Where a consolidated transcript goes. */
export type TranscriptTarget = "editor" | "session" | "turn" | "entry" | "none";

/** Mode-specific realtime behavior for debug. */
export interface DebugBehavior {
	/** The model answers in text (conversation session). Off = pure transcription session (ASR only). */
	responds: boolean;
}

export interface VoiceModeSpec {
	id: VoiceMode;
	/** Label for `/stt-live status`. */
	label: string;
	/** Segment in the `/stt-live` command description. */
	commandHint: string;
	experimental?: boolean;
	/** Realtime session shape (passed to `buildSessionUpdate`). */
	sessionUpdate: SessionUpdateOptions;
	/** The client VAD requests a spoken response on commit. */
	clientCommitResponse: boolean;
	/** Append the pi session startup context to the instructions. */
	startupContext: boolean;
	/** Transcript routing, per speaker. */
	userTranscript: TranscriptTarget;
	agentTranscript: TranscriptTarget;
	/** Delegation through `background_agent`. */
	delegation: "on" | "off";
	/** Reply to the model when it calls `background_agent` with delegation off. */
	delegationRefusal: string;
	/** Announce pi prompts (permission, error, confirmation) by voice. */
	announcePrompts: boolean;
	/** Debug link-testing behavior. Ignored by the other modes. */
	debug?: DebugBehavior;
}

const DICTATION_INSTRUCTIONS =
	"Dictation mode: you are the speech engine of a dictation interface. The user's words " +
	"are written into a text editor for the user to review and submit with ENTER. " +
	"Never speak, never produce output, never call any tool.";

const DEBUG_INSTRUCTIONS_BASE =
	"Debug mode: the backend agent is not connected. Never call background_agent. " +
	"The user is testing the voice link; ";

export const VOICE_MODES: Record<VoiceMode, VoiceModeSpec> = {
	dictate: {
		id: "dictate",
		label: "dictate",
		commandHint: "start/dictate",
		sessionUpdate: { outputModalities: ["text"], withTools: false, createResponse: false },
		clientCommitResponse: false,
		startupContext: false,
		userTranscript: "editor",
		agentTranscript: "none",
		delegation: "off",
		delegationRefusal: "Dictation mode: I only write your words to the editor.",
		announcePrompts: false,
	},
	unattended: {
		id: "unattended",
		label: "unattended (experimental)",
		commandHint: "unattended experimental",
		experimental: true,
		sessionUpdate: {},
		clientCommitResponse: true,
		startupContext: true,
		userTranscript: "session",
		agentTranscript: "session",
		delegation: "on",
		delegationRefusal: "",
		announcePrompts: true,
	},
	debug: {
		id: "debug",
		label: "debug",
		commandHint: "debug test link",
		sessionUpdate: { withTools: false },
		// Pre-connection default; start() derives it from `debug.responds`.
		clientCommitResponse: false,
		startupContext: false,
		userTranscript: "entry",
		agentTranscript: "none",
		delegation: "off",
		delegationRefusal: "Debug mode: the backend is not connected. I can only chat.",
		announcePrompts: false,
		debug: { responds: false },
	},
};

/** The realtime instructions for a mode. `basePrompt` is the provider prompt or the built-in persona. */
export function buildModeInstructions(spec: VoiceModeSpec, basePrompt: string, startupContext: string): string {
	if (spec.id === "dictate") return DICTATION_INSTRUCTIONS;
	if (spec.id === "debug") {
		const how = spec.debug?.responds
			? "answer conversationally, in text only; the transcript of your answer is shown in the console. Never speak."
			: "the session transcribes your speech; the transcript is shown in the console.";
		return `${basePrompt}\n\n${DEBUG_INSTRUCTIONS_BASE}${how}`;
	}
	return buildInstructions(basePrompt, spec.startupContext ? startupContext : "");
}

/**
 * The `session.update` overrides for a mode. Debug derives its shape from
 * `debug.responds` at runtime; the other modes use their static entry.
 */
export function sessionUpdateFor(spec: VoiceModeSpec): SessionUpdateOptions {
	return spec.id === "debug" ? debugSessionUpdate(spec) : spec.sessionUpdate;
}

/** The session can produce spoken replies. Debug never speaks. */
export function modeRespondsAudio(spec: VoiceModeSpec): boolean {
	if (spec.id === "debug") return false;
	return (spec.sessionUpdate.outputModalities ?? ["audio"]).includes("audio");
}

/**
 * Debug `session.update` shape. `responds` opens a conversation with a
 * text-only answer (the client VAD gate sends `response.create` on commit);
 * otherwise it requests a transcription session: the gateway ASRs each
 * committed turn and the model never answers.
 */
export function debugSessionUpdate(spec: VoiceModeSpec): SessionUpdateOptions {
	if (spec.debug?.responds) {
		return {
			outputModalities: ["text"],
			withTools: false,
			createResponse: false,
		};
	}
	return {
		sessionType: "transcription",
		withTools: false,
		createResponse: false,
	};
}

/** Built-in persona + realtime start policy (used when the provider has no custom prompt). */
export function defaultBasePrompt(userName = "there"): string {
	return `${backendPrompt(userName)}\n\n${START_INSTRUCTIONS}`;
}
