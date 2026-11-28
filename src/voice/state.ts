/**
 * View-state transitions for the voice session.
 *
 * The phase is computed from events by a pure reducer; the mute flag and the
 * delegation state are inputs, not stored state. `index.ts` only dispatches
 * events and reads the resulting view.
 */

import type { VoiceViewState } from "../ui/phases.ts";

/** Inputs the phase depends on but does not store. */
export interface ViewInput {
	/** Capture is muted. */
	muted: boolean;
	/** A delegated pi turn is in progress. */
	working: boolean;
}

export type ViewEvent =
	| { type: "start" }
	| { type: "ready" }
	| { type: "speak" }
	| { type: "spoken" }
	| { type: "interrupt" }
	| { type: "speechStopped" }
	| { type: "working" }
	| { type: "workingDone" }
	| { type: "mute" }
	| { type: "unmute" }
	| { type: "stop" };

/**
 * Next view state.
 *
 * - `interrupt` (barge-in, client or server) unconditionally goes to
 *   `listening`: mute only affects capture, and the reply stops playing.
 * - `speechStopped` (server VAD) does not touch `speaking`: the client keeps
 *   tracking its own playback.
 * - `stop` goes to `stopping` and clears `speaking`: the session is over and
 *   the mic is closed; it never "listens" while stopped.
 */
export function nextView(view: VoiceViewState, input: ViewInput, event: ViewEvent): VoiceViewState {
	switch (event.type) {
		case "start":
			return { phase: "starting", speaking: false };
		case "ready":
			return { ...view, phase: input.muted ? "muted" : "listening" };
		case "stop":
			return { phase: "stopping", speaking: false };
		case "speak":
			return { phase: "speaking", speaking: true };
		case "spoken":
			return { phase: input.working ? "working" : input.muted ? "muted" : "listening", speaking: false };
		case "interrupt":
			return { phase: "listening", speaking: false };
		case "speechStopped":
			return { ...view, phase: input.working ? "working" : "listening" };
		case "working":
			return { ...view, phase: "working" };
		case "workingDone":
			return { ...view, phase: input.muted ? "muted" : "listening" };
		case "mute":
			return { ...view, phase: "muted" };
		case "unmute":
			return { ...view, phase: view.speaking ? "speaking" : "listening" };
	}
}
