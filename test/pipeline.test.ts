/** VAD pipeline: pre-VAD stage chain, scorer registry, labels, reset/dispose. */
import assert from "node:assert/strict";
import { register } from "node:module";
import { test } from "node:test";

register("./stub-hooks.mjs", import.meta.url);
import type { PreVadStage, ScorerDeps } from "../src/audio/pipeline.ts";
import type { VadSettings } from "../src/config.ts";
const { createVadPipeline } = await import("../src/audio/pipeline.ts");
const { RmsScorer } = await import("../src/audio/vad.ts");

const cfg: VadSettings = { engine: "rms", mode: "normal", onsetMs: 60, hangoverMs: 700, prefillMs: 450, commitResponse: true };

/** Deterministic deps: rms scorer, and a gate spy that forwards everything. */
const spyDeps = (gateSpy: { push?: (frame: Buffer) => { frames: Buffer[]; events: unknown[] }; reset?: () => void }) => {
	const deps: ScorerDeps = {
		createScorer: async () => new RmsScorer(),
		createGate: () => {
			const real = {
				phase: "silent",
				push: (f: Buffer) => ({ frames: [f], events: [] }),
				reset: () => {},
				dispose: () => {},
			};
			return {
				get phase() {
					return real.phase;
				},
				push: (f: Buffer) => (gateSpy.push ? gateSpy.push(f) : real.push(f)),
				reset: () => {
					real.reset();
					gateSpy.reset?.();
				},
				dispose: real.dispose,
			} as any;
		},
	};
	return deps;
};

test("pass-through with no stages: frames go to the gate unchanged", async () => {
	const seen: Buffer[] = [];
	const frame = Buffer.from([1, 2, 3, 4]);
	const p = await createVadPipeline(cfg, [], spyDeps({ push: (f) => { seen.push(f); return { frames: [f], events: [] }; } }), () => {});
	assert.equal(p.push(frame).frames.length, 1);
	assert.equal(seen[0], frame);
	assert.equal(p.phase, "silent");
});

test("stage chain runs in order, each sees the previous output", async () => {
	const order: string[] = [];
	const stage = (name: string, delta: number): PreVadStage => ({
		name,
		process(frame: Buffer) {
			order.push(name);
			const out = Buffer.from(frame);
			out[0] = (out[0] + delta) % 256;
			return out;
		},
	});
	const a = stage("gain", 10);
	const b = stage("denoise", 20);
	let gateInput: Buffer | undefined;
	const p = await createVadPipeline(cfg, [a, b], spyDeps({ push: (f) => { gateInput = f; return { frames: [f], events: [] }; } }), () => {});
	const frame = Buffer.from([1, 2]);
	p.push(frame);
	assert.deepEqual(order, ["gain", "denoise"]);
	assert.equal(gateInput![0], 31);
	assert.equal(gateInput![1], 2);
});

test("label: engine and scorer kind, stage names appended in order", async () => {
	const stage = (name: string): PreVadStage => ({ name, process: (f) => f });
	const plain = await createVadPipeline(cfg, [], spyDeps({}), () => {});
	assert.equal(plain.label, "rms · rms");
	const withStages = await createVadPipeline(cfg, [stage("gain"), stage("denoise")], spyDeps({}), () => {});
	assert.equal(withStages.label, "rms · rms · gain -> denoise");
});

test("server engine labels as pass-through", async () => {
	const deps: ScorerDeps = { createScorer: async () => null, createGate: (o) => ({ phase: "silent", push: (f: Buffer) => ({ frames: [f], events: [] }), reset() {}, dispose() {} }) as any };
	const p = await createVadPipeline({ ...cfg, engine: "server" }, [], deps, () => {});
	assert.equal(p.label, "server");
});

test("reset and dispose propagate to stages and the gate", async () => {
	const calls: string[] = [];
	const stage: PreVadStage = {
		name: "s",
		process: (f) => f,
		reset: () => calls.push("reset"),
		dispose: () => calls.push("dispose"),
	};
	const gateSpy: any = { reset: () => calls.push("gate.reset") };
	const p = await createVadPipeline(cfg, [stage], spyDeps(gateSpy), () => {});
	p.reset();
	p.dispose();
	assert.deepEqual(calls, ["reset", "gate.reset", "dispose"]);
});
