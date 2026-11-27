/**
 * Voice status line for the native footer: `voice ● listening`.
 *
 * The footer still shows tokens/git/model next to it. The transcript is not
 * part of the status: it is already in the editor (dictate) or the session
 * stream (unattended).
 */

import type { Theme } from "@earendil-works/pi-tui";
import { PHASES, type VoiceViewState } from "./phases.ts";

export function statusText(state: VoiceViewState, theme: Theme): string {
	const p = PHASES[state.phase];
	const dot = p.dot === "on" ? theme.fg("accent", "●") : theme.fg("dim", "○");
	return `${theme.fg("muted", "voice")} ${dot} ${theme.fg(p.labelColor, p.label)}`;
}
