/**
 * `/stt-live` command metadata and action parsing, derived from the mode table.
 *
 * The action list, argument completions, description, usage hint, and the
 * start/stop decision are computed from `VOICE_MODES`; adding a mode extends
 * the command with no changes here. The action handlers live in index.ts
 * (they close over the session state).
 */

import { VOICE_MODES, VOICE_MODE_IDS, type VoiceMode } from "../modes.ts";

export const STT_COMMAND = "stt-live";

/** Non-mode actions, in completion order. */
const OTHER_ACTIONS = ["stop", "mute", "unmute", "status"] as const;

/** All valid first arguments, in completion order. */
export const STT_COMMAND_ACTIONS: readonly string[] = ["start", ...VOICE_MODE_IDS, ...OTHER_ACTIONS];

/** True when the argument selects a session mode. */
export function isModeAction(action: string): action is (typeof VOICE_MODE_IDS)[number] {
	return (VOICE_MODE_IDS as readonly string[]).includes(action);
}

/** The two lifecycle actions, resolved from the command argument. */
export type SttLifecycle =
	/** A session should start in the default or named mode. */
	| { kind: "start"; mode?: VoiceMode }
	/** An active session should stop. */
	| { kind: "stop" };

/**
 * Resolve a `/stt-live` argument into start or stop. A bare call, `start`, or
 * a mode action starts a session (in the given mode); `stop` stops it. When a
 * session is already active, every argument becomes the toggle-stop.
 */
export function resolveSttAction(args: string | undefined, active: boolean): SttLifecycle {
	const action = (args || "").trim().toLowerCase();
	if (action === "stop") return { kind: "stop" };
	if (active) return { kind: "stop" }; // toggle: a bare call or any mode restarts only from idle
	return isModeAction(action) ? { kind: "start", mode: action } : { kind: "start" };
}

/** Argument completions for the given prefix. */
export function completeActions(prefix: string): Array<{ value: string; label: string }> {
	return STT_COMMAND_ACTIONS.filter((option) => option.startsWith(prefix)).map((option) => ({
		value: option,
		label: option,
	}));
}

/** Command description: one segment per mode, then the fixed actions. */
export function commandDescription(): string {
	const segments = VOICE_MODE_IDS.map((id) => VOICE_MODES[id].commandHint);
	return `Real-time voice (${[...segments, ...OTHER_ACTIONS].join(" | ")})`;
}

/** Usage hint for an unknown action. */
export function usageHint(action: string): string {
	const list = STT_COMMAND_ACTIONS.slice();
	const last = list.pop()!;
	return `/stt-live ${action}: use ${list.join(", ")}, or ${last} (see /stt-settings)`;
}
