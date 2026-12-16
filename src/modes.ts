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
 *   message on conversation providers); the voice model runs the unattended
 *   prompt and can delegate work.
 * - `debug`: test the voice link. The user transcript prints as a mic line in
 *   the console; nothing reaches the pi session.
 */

import { buildInstructions, type SessionUpdateOptions } from "./realtime.ts";
import {
	DEBUG_INSTRUCTIONS_BASE,
	DEBUG_RESPONDS_HOW,
	DEBUG_TRANSCRIBE_HOW,
	DICTATION_INSTRUCTIONS,
	START_INSTRUCTIONS,
	backendPrompt,
	promptLanguage,
	renderPromptTemplate,
	unattendedPrompt,
} from "./prompts.ts";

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

/**
 * The realtime instructions for a mode. `modePrompt` is the per-mode override
 * (`settings.prompts[mode]`); when absent, `basePrompt` (the provider prompt or
 * the built-in persona) plus the built-in defaults are used. A mode override
 * replaces the built-in instructions for that mode; the startup context is
 * still appended where the spec asks for it.
 *
 * `variables` carries the template substitutions (`user_nickname`, `language`)
 * and is applied to every branch, so a built-in default and an override see the
 * same tokens. `language` is the raw code from the config entry: it drives both
 * `{{ language }}` and the dictate clause below.
 *
 * The dictate default gets a language clause because on an ASR-only provider the
 * model has no other signal for which language to expect. That clause is built
 * from the code, not from a rendered token, so an unknown code leaves the plain
 * default instead of showing a literal `{{ language }}` to the model.
 */
export function buildModeInstructions(
	spec: VoiceModeSpec,
	basePrompt: string,
	startupContext: string,
	modePrompt?: string,
	variables: Record<string, string> = {},
	language?: string,
): string {
	const render = (text: string) => renderPromptTemplate(text, variables);
	const override = modePrompt?.trim();
	if (override) return buildInstructions(render(override), spec.startupContext ? startupContext : "");
	if (spec.id === "dictate") return dictationInstructions(language);
	if (spec.id === "debug") {
		const how = spec.debug?.responds ? DEBUG_RESPONDS_HOW : DEBUG_TRANSCRIBE_HOW;
		return `${render(basePrompt)}\n\n${DEBUG_INSTRUCTIONS_BASE}${how}`;
	}
	return buildInstructions(render(basePrompt), spec.startupContext ? startupContext : "");
}

/**
 * The built-in dictation instructions for a language code. The clause is built
 * here rather than as a template token, so an unknown code degrades to the plain
 * default instead of leaving `{{ language }}` visible in a prompt the model reads.
 */
export function dictationInstructions(language?: string): string {
	const name = promptLanguage(language).language;
	if (!name) return DICTATION_INSTRUCTIONS;
	return `${DICTATION_INSTRUCTIONS} Transcribe only in ${name}; never translate or switch to another language.`;
}

/**
 * The `session.update` overrides for a mode. Debug derives its shape from
 * `debug.responds` at runtime; the other modes use their static entry.
 */
export function sessionUpdateFor(spec: VoiceModeSpec): SessionUpdateOptions {
	return spec.id === "debug" ? debugSessionUpdate(spec) : spec.sessionUpdate;
}

/** The session update requests audio output (default `["audio"]`); the mode
 * responds with spoken replies. Debug never speaks. Also the condition for
 * the text-only re-request in `resolveSessionAdaptation` (provider.ts). */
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
export function defaultBasePrompt(userNickname = "user", language?: string): string {
	return `${backendPrompt(userNickname, language)}\n\n${renderPromptTemplate(START_INSTRUCTIONS, promptLanguage(language))}`;
}

/**
 * The built-in instructions for a mode when the provider has no custom
 * `prompt`. Unattended ships its own default (unattended.md, with its own
 * language section); the other modes share the backend persona + start
 * policy. Precedence is unchanged: prompts[mode] > provider prompt > here.
 */
export function modeDefaultPrompt(
	spec: VoiceModeSpec,
	userNickname = "user",
	language?: string,
): string {
	if (spec.id === "unattended") return unattendedPrompt(userNickname, language);
	return defaultBasePrompt(userNickname, language);
}
