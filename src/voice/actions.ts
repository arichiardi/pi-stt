/**
 * `/stt-live` action parsing: the start/stop decision from the command argument.
 *
 * Pure and data-driven, like the rest of `voice/`: the mode ids come from
 * `VOICE_MODES`, so adding a mode extends the accepted arguments with no new
 * branches. The handlers that run the actions live in index.ts (they close
 * over the session state); this module only decides what an argument means.
 */

import { VOICE_MODE_IDS, type VoiceMode } from "../modes.ts";

/** True when the argument selects a session mode. */
export function isModeAction(action: string): action is VoiceMode {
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
