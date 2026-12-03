/**
 * VAD pipeline: pre-VAD stages, then the speech gate.
 *
 * Capture frames (20 ms, PCM16LE mono, 24 kHz) pass through the pre-VAD
 * stages in order, then through the gate that decides turn boundaries.
 * Noise reduction and/or volume normalization will be added as stages to
 * improve the gate's reliability; the stage list is empty for now, and
 * adding a stage is a data change, not a rewrite of the audio path.
 *
 * The `server` engine is a pass-through (no scorer, no events): frames go
 * straight to the provider, whose VAD owns the turn.
 */

import type { VadSettings } from "../config.ts";
import {
	SpeechGate,
	createScorer as loadScorer,
	type FrameScorer,
	type GatePhase,
	type PushResult,
	type SpeechGateOptions,
} from "./vad.ts";

/**
 * A stage before the VAD gate: takes one 20 ms capture frame and returns one
 * of the same shape. Stages may be stateful (resampler tails, gain state), so
 * `reset`/`dispose` cover session boundaries.
 */
export interface PreVadStage {
	readonly name: string;
	process(frame: Buffer): Buffer;
	reset?(): void;
	dispose?(): void;
}

/** Injectable deps; the defaults load libfvad (WASM) and build `SpeechGate`. */
export interface ScorerDeps {
	createScorer: (
		engine: VadSettings["engine"],
		mode: VadSettings["mode"],
		onWarn: (message: string) => void,
	) => Promise<FrameScorer | null>;
	createGate: (options: SpeechGateOptions) => SpeechGate;
}

export const defaultScorerDeps: ScorerDeps = {
	createScorer: (engine, mode, onWarn) => loadScorer(engine, mode, onWarn),
	createGate: (options) => new SpeechGate(options),
};

export interface VadPipeline {
	/** `"server"`, or the engine with the scorer kind, stage names appended. */
	readonly label: string;
	/** Gate phase (`silent`/`speaking`); `silent` on the pass-through. */
	readonly phase: GatePhase;
	/** Tracked noise floor (0 until the first non-speech frame updates the window). */
	readonly noiseFloor: number;
	/** Level a frame must reach to count as speech (0 while the gate is off). */
	readonly gateLevel: number;
	/** Runs the stage chain, then the gate. */
	push(frame: Buffer): PushResult;
	/** Resets stages and gate state (pre-roll, counters, resampler tail). */
	reset(): void;
	/** Disposes stages and the gate (and its scorer). */
	dispose(): void;
}

export async function createVadPipeline(
	cfg: VadSettings,
	stages: readonly PreVadStage[],
	deps: ScorerDeps,
	onWarn: (message: string) => void,
): Promise<VadPipeline> {
	const scorer = await deps.createScorer(cfg.engine, cfg.mode, onWarn);
	const gate = deps.createGate({
		scorer,
		onsetMs: cfg.onsetMs,
		hangoverMs: cfg.hangoverMs,
		prefillMs: cfg.prefillMs,
		onWarn,
	});
	const engineLabel = scorer ? `${cfg.engine} · ${scorer.kind === "fvad" ? "wasm" : "rms"}` : "server";
	const label = stages.length ? `${engineLabel} · ${stages.map((s) => s.name).join(" -> ")}` : engineLabel;
	return {
		label,
		get phase() {
			return gate.phase;
		},
		get noiseFloor() {
			return gate.noiseFloor;
		},
		get gateLevel() {
			return gate.gateLevel;
		},
		push(frame: Buffer): PushResult {
			let f = frame;
			for (const stage of stages) f = stage.process(f);
			return gate.push(f);
		},
		reset(): void {
			for (const stage of stages) stage.reset?.();
			gate.reset();
		},
		dispose(): void {
			for (const stage of stages) stage.dispose?.();
			gate.dispose();
		},
	};
}
