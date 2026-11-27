/**
 * Voice session view model and the phase table.
 *
 * `PHASES` is the single source for how a phase renders (label, dot, colors),
 * used by both the editor widget and the footer status.
 */

export type VoicePhase = "starting" | "listening" | "muted" | "speaking" | "working" | "stopping";

export interface VoiceViewState {
	phase: VoicePhase;
	/** Peak mic RMS since the last read, 0..1 (consumed by the wave). */
	takeMicLevel?: () => number;
	/** Agent speech in progress. */
	speaking: boolean;
}

export interface PhaseStyle {
	label: string;
	/** `on` renders an accent `●`; `off` renders a dim `○`. */
	dot: "on" | "off";
	labelColor: "muted" | "dim";
	barColor: "accent" | "dim";
}

export const PHASES: Record<VoicePhase, PhaseStyle> = {
	starting: { label: "connecting", dot: "on", labelColor: "muted", barColor: "accent" },
	listening: { label: "listening", dot: "on", labelColor: "muted", barColor: "accent" },
	muted: { label: "muted", dot: "off", labelColor: "dim", barColor: "dim" },
	speaking: { label: "speaking", dot: "on", labelColor: "muted", barColor: "accent" },
	working: { label: "delegated", dot: "on", labelColor: "muted", barColor: "accent" },
	stopping: { label: "stopping", dot: "off", labelColor: "dim", barColor: "dim" },
};
