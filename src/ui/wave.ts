/**
 * Wave / meter math for the voice UI.
 *
 * Pure functions and a small auto-gain class: map a linear RMS level (0..1)
 * to a perceptual 0..1 and render it as block bars. No terminal or theme
 * dependencies, so it is easy to unit test.
 */

const BLOCKS = ["▁", "▂", "▃", "▄", "▅", "▆", "▇", "█"];
/** Bars per wave. */
export const BARS = 10;
/** Meter floor (dB). Background noise stays below; typical speech rises to ~-20 dB. */
const FLOOR_DB = -55;
/** Meter ceiling (dB). Above this the bar is full. */
const CEIL_DB = -12;
/** Mic picked up (measured with user speech): noise ~-48..-43 dB, typical speech -45..-30 dB, peak ~-22 dB. */
const MIC_FLOOR_DB = -48;
const MIC_CEIL_DB = -28;
/** Fast rise (attack) and soft fall (release) so the bar does not jitter. */
const ATTACK = 0.75;
const RELEASE = 0.15;
/** Auto gain: minimum reference, peak decay per tick, and noise gate (RMS). */
const REF_MIN = 0.003;
const PEAK_DECAY = 0.985;
const GATE = 0.0015;

function dbToUnit(level: number, floorDb: number, ceilDb: number): number {
	if (!(level > 0)) return 0;
	const db = 20 * Math.log10(level);
	return Math.max(0, Math.min(1, (db - floorDb) / (ceilDb - floorDb)));
}

/** Maps linear RMS (0..1) to 0..1 on a log, perceptual scale. */
export function levelToUnit(level: number): number {
	return dbToUnit(level, FLOOR_DB, CEIL_DB);
}

/** Same log scale, with the mic floor and ceiling. */
export function micLevelToUnit(level: number): number {
	return dbToUnit(level, MIC_FLOOR_DB, MIC_CEIL_DB);
}

/**
 * Auto gain: normalizes by the recent peak, with slow decay.
 * The mic captures much less than the agent output; without this the bar stays low.
 * Below `gate` is silence.
 */
export class AutoGain {
	private peak = REF_MIN;
	unit(level: number): number {
		if (!(level > GATE)) {
			this.peak = Math.max(REF_MIN, this.peak * PEAK_DECAY);
			return 0;
		}
		this.peak = Math.max(level, this.peak * PEAK_DECAY, REF_MIN);
		return Math.min(1, level / this.peak);
	}
}

/** Smooths a level with fast attack and slow release. */
export function envelope(prev: number, target: number): number {
	const k = target > prev ? ATTACK : RELEASE;
	return prev + (target - prev) * k;
}

/**
 * Wave in two rows (16 levels): the top row fills only after the bottom row is full.
 * Returns [topRow, bottomRow], both `width` columns wide, newest on the right.
 */
export function waveRows(history: readonly number[], width: number): [string, string] {
	const start = Math.max(0, history.length - width);
	const pad = width - (history.length - start);
	let top = " ".repeat(pad);
	let bottom = " ".repeat(pad);
	for (let i = start; i < history.length; i++) {
		const total = Math.round(Math.max(0, Math.min(1, history[i])) * 16);
		const low = Math.min(8, total);
		const high = Math.max(0, total - 8);
		bottom += low === 0 ? " " : BLOCKS[low - 1];
		top += high === 0 ? " " : BLOCKS[high - 1];
	}
	return [top, bottom];
}

/** One bar per sample (0..1), newest on the right; pads the left with `▁`. */
export function wave(history: readonly number[], width: number): string {
	const start = Math.max(0, history.length - width);
	let out = BLOCKS[0].repeat(width - (history.length - start));
	for (let i = start; i < history.length; i++) {
		out += BLOCKS[Math.min(BLOCKS.length - 1, Math.round(history[i] * (BLOCKS.length - 1)))];
	}
	return out;
}

export function meter(level: number, width = BARS): string {
	return wave(Array.from({ length: width }, () => levelToUnit(level)), width);
}
