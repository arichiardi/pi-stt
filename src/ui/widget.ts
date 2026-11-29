/**
 * One-line voice status widget above the editor:
 *   ● listening  ▁ ▂ ▄ ▆ █ ▅ ▃ ▂ ▁ ▁
 * (plus a trailing blank line, to keep a gap from the editor's Working line)
 *
 * Animated: a 30 ms timer reads the mic level, feeds the wave history, and
 * requests a redraw. The phase (dot, label, bar color) comes from the PHASES
 * table. The transcript is not shown here; it is already in the editor or the
 * session stream.
 */

import type { Component, TUI, Theme } from "@earendil-works/pi-tui";
import { truncateToWidth } from "@earendil-works/pi-tui";
import { PHASES, type VoiceViewState } from "./phases.ts";
import { BARS, envelope, micLevelToUnit, wave } from "./wave.ts";

const WAVE_MS = 30;

class VoiceWidget implements Component {
	private timer: ReturnType<typeof setInterval> | undefined;
	private readonly micHistory: number[] = [];
	private micEnv = 0;
	private readonly state: () => VoiceViewState;
	private readonly tui: TUI;
	private readonly theme: Theme;

	constructor(state: () => VoiceViewState, tui: TUI, theme: Theme) {
		this.state = state;
		this.tui = tui;
		this.theme = theme;
		this.timer = setInterval(() => {
			const s = this.state();
			const mic = s.takeMicLevel?.() ?? 0;
			// Maps absolute dB: normalizing by peak (AutoGain) flattens everything to a full bar.
			const micTarget = s.phase === "muted" ? 0 : micLevelToUnit(mic);
			if (s.phase === "muted") {
				this.micHistory.length = 0;
				this.micEnv = 0;
			} else {
				this.micEnv = envelope(this.micEnv, micTarget);
			}
			push(this.micHistory, this.micEnv);
			this.tui.requestRender();
		}, WAVE_MS);
	}

	invalidate(): void {}

	dispose(): void {
		if (this.timer) clearInterval(this.timer);
		this.timer = undefined;
	}

	render(width: number): string[] {
		const state = this.state();
		const theme = this.theme;
		const p = PHASES[state.phase];
		const dot = p.dot === "on" ? theme.fg("accent", "●") : theme.fg("dim", "○");
		const label = theme.fg(p.labelColor, p.label);
		const bars = wave(state.phase === "muted" ? [] : this.micHistory, BARS).split("").join(" ");
		// Trailing blank line: the editor's Working line sits right below the widget.
		return [truncateToWidth(`  ${dot} ${label}  ${theme.fg(p.barColor, bars)}`, width), ""];
	}
}

function push(history: number[], value: number): void {
	history.push(value);
	if (history.length > BARS) history.shift();
}

export function createVoiceWidget(state: () => VoiceViewState) {
	return (tui: TUI, theme: Theme): Component & { dispose?(): void } =>
		new VoiceWidget(state, tui, theme);
}
