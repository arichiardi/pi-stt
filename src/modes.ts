/**
 * Voice session modes, as data.
 *
 * A mode is a table entry (`VOICE_MODES`); the runtime interprets the spec.
 * Adding a mode means adding an entry here, not a branch in index.ts.
 *
 * - `dictate` (default): voice typing. The user transcript is appended to the
 *   editor; ENTER submits it as a normal turn. The voice model is a silent
 *   listener (no tools, no audio, no response).
 * - `unattended` (experimental): transcripts append to the session as visible
 *   messages (no turn), so the agent evaluates them in the model context; the
 *   voice model keeps the backend prompt and can delegate work.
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
export type TranscriptTarget = "editor" | "session" | "entry" | "none";

export interface VoiceModeSpec {
	id: VoiceMode;
	/** Label for `/stt-live status`. */
	label: string;
	/** Segment in the `/stt-live` command description. */
	commandHint: string;
	experimental?: boolean;
	/** Start notification. */
	startedNote: string;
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
}

const DICTATION_INSTRUCTIONS =
	"Dictation mode: you are the speech engine of a dictation interface. The user's words " +
	"are written into a text editor for the user to review and submit with ENTER. " +
	"Never speak, never produce output, never call any tool.";

const DEBUG_INSTRUCTIONS =
	"Debug mode: the backend agent is not connected. Never call background_agent. " +
	"The user is testing the voice link; answer conversationally only.";

export const VOICE_MODES: Record<VoiceMode, VoiceModeSpec> = {
	dictate: {
		id: "dictate",
		label: "dictate",
		commandHint: "start/dictate",
		startedNote: "Dictation started: your words appear in the editor; press ENTER to send.",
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
		startedNote:
			"Voice session started (unattended, experimental: your words reach the agent automatically, no ENTER).",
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
		startedNote: "Voice test session started (debug: your transcript prints, nothing reaches the pi session).",
		sessionUpdate: { withTools: false },
		clientCommitResponse: true,
		startupContext: false,
		userTranscript: "entry",
		agentTranscript: "none",
		delegation: "off",
		delegationRefusal: "Debug mode: the backend is not connected. I can only chat.",
		announcePrompts: false,
	},
};

/** The realtime instructions for a mode. `basePrompt` is the provider prompt or the built-in persona. */
export function buildModeInstructions(spec: VoiceModeSpec, basePrompt: string, startupContext: string): string {
	if (spec.id === "dictate") return DICTATION_INSTRUCTIONS;
	if (spec.id === "debug") return `${basePrompt}\n\n${DEBUG_INSTRUCTIONS}`;
	return buildInstructions(basePrompt, spec.startupContext ? startupContext : "");
}

/** The session can produce spoken replies. */
export function modeRespondsAudio(spec: VoiceModeSpec): boolean {
	return (spec.sessionUpdate.outputModalities ?? ["audio"]).includes("audio");
}

/** Built-in persona + realtime start policy (used when the provider has no custom prompt). */
export function defaultBasePrompt(userName = "there"): string {
	return `${backendPrompt(userName)}\n\n${START_INSTRUCTIONS}`;
}
