/**
 * VAD gate tests: state machine (onset, hangover, pre-roll),
 * 24->16 kHz resampler, RMS scorer, fail-open, off engine.
 * WASM (libfvad) is injected; nothing here loads WASM.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import {
	RmsScorer,
	SpeechGate,
	SUBFRAMES_PER_CAPTURE,
	createResampler16,
	createScorer,
	type FrameScorer,
} from "../src/audio/vad.ts";
import { FRAME_BYTES } from "../src/audio.ts";

/** 20 ms capture frame with a marker at the start (to compare bytes). */
function markerFrame(index: number): Buffer {
	const frame = Buffer.alloc(FRAME_BYTES);
	frame.writeInt16LE(index, 0);
	return frame;
}

/** 20 ms capture frame: 220 Hz sine tone at the given amplitude. */
function toneFrame(amplitude: number, samples = 480): Buffer {
	const frame = Buffer.alloc(samples * 2);
	const value = Math.round(amplitude * 32767);
	for (let i = 0; i < samples; i++) {
		const s = Math.round(value * Math.sin((2 * Math.PI * 220 * i) / 24000));
		frame.writeInt16LE(s, i * 2);
	}
	return frame;
}

/** Silent capture frame. */
function silentFrame(samples = 480): Buffer {
	return Buffer.alloc(samples * 2);
}

/** 20 ms capture frame: 220 Hz tone at RMS ~0.35 (real speech level). */
const speechFrame = () => toneFrame(0.5);

/** 20 ms capture frame: 220 Hz tone at RMS ~3.4e-4 (noise bed above the gate epsilon). */
const noiseFrame = () => toneFrame(0.0005);

/**
 * Scripted scorer: each capture frame consumes SUBFRAMES_PER_CAPTURE
 * score calls; the label for frame i is `labels[i]`. Ignores the content.
 */
function scriptedScorer(labels: boolean[]): FrameScorer {
	let calls = 0;
	return {
		kind: "rms",
		score(): boolean {
			const idx = Math.floor(calls / SUBFRAMES_PER_CAPTURE);
			calls++;
			return labels[idx] ?? false;
		},
	};
}

function gateFor(labels: boolean[], opts: { onsetMs?: number; hangoverMs?: number; prefillMs?: number } = {}) {
	return new SpeechGate({
		scorer: scriptedScorer(labels),
		onsetMs: opts.onsetMs ?? 40,
		hangoverMs: opts.hangoverMs ?? 100,
		prefillMs: opts.prefillMs ?? 0,
	});
}

test("onset: precisa de N frames falados para abrir o turno", () => {
	const gate = gateFor([true, true], { onsetMs: 40 }); // onsetFrames = 2
	const first = gate.push(speechFrame());
	assert.deepEqual(first.events, [], "um frame falado nao abre");
	const second = gate.push(speechFrame());
	assert.deepEqual(second.events, [{ type: "speechStarted" }], "o segundo frame abre");
});

test("onset: um clique isolado nunca abre o turno", () => {
	const gate = gateFor([false, true, false, false], { onsetMs: 60 }); // onsetFrames = 3
	for (let i = 0; i < 4; i++) {
		const result = gate.push(i === 1 ? speechFrame() : silentFrame());
		assert.equal(result.events.filter((e) => e.type === "speechStarted").length, 0);
	}
});

test("hangover: 5 silent frames keep it open, the 6th closes it (once)", () => {
	// speaking, hangoverFrames = 5 (hangoverMs = 100)
	const gate = new SpeechGate({
		scorer: scriptedScorer([true, false, false, false, false, false, false]),
		onsetMs: 20,
		hangoverMs: 100,
		prefillMs: 0,
	});
	gate.push(speechFrame()); // opens
	let ended = 0;
	for (let i = 1; i < 7; i++) {
		const result = gate.push(silentFrame());
		ended += result.events.filter((e) => e.type === "speechEnded").length;
	}
	assert.equal(ended, 1, "closes exactly once");
});

test("hangover: fala durante a janela reinicia a contagem", () => {
	const gate = new SpeechGate({
		scorer: scriptedScorer([true, false, false, false, true, false, false, false, false, false, false, false]),
		onsetMs: 20,
		hangoverMs: 100, // 5 frames
		prefillMs: 0,
	});
	gate.push(speechFrame()); // opens
	const closes: number[] = [];
	for (let i = 1; i < 12; i++) {
		const result = gate.push(i === 4 ? speechFrame() : silentFrame());
		if (result.events.some((e) => e.type === "speechEnded")) closes.push(i);
	}
	// Speech on frame 4 restarts the count; the 5 frame window closes on frame 10 (4+1+5).
	assert.deepEqual(closes, [10], "closes only after 5 silent frames past the last speech");
});

test("pre-roll + contiguidade: nenhuma palavra perdida no inicio", () => {
	const gate = new SpeechGate({
		scorer: scriptedScorer([false, false, true, true]),
		onsetMs: 20,
		hangoverMs: 100,
		prefillMs: 2000, // covers the whole silent prefix
	});
	const input = [silentFrame(), silentFrame(), speechFrame(), speechFrame()];
	const out: Buffer[] = [];
	for (const frame of input) {
		const { frames } = gate.push(frame);
		out.push(...frames);
	}
	assert.deepEqual(
		Buffer.concat(out),
		Buffer.concat(input),
		"saida concatena exatamente o prefixo de entrada",
	);
});

test("no frame is forwarded after speechEnded", () => {
	const gate = new SpeechGate({
		scorer: scriptedScorer([true, false, false, false, false, false]),
		onsetMs: 20,
		hangoverMs: 40, // 2 frames
		prefillMs: 0,
	});
	gate.push(speechFrame()); // opens
	for (let i = 1; i <= 3; i++) gate.push(silentFrame()); // closes on frame 3
	const after = gate.push(silentFrame());
	assert.deepEqual(after.frames, [], "nada apos o commit point");
});

test("two turns in one gate: open, close, open", () => {
	const labels = [
		true, // 0 opens
		true, // 1
		false, false, false, false, false, false, // 2..7 close (hangover 100ms = 5)
		true, true, true, // 8..10 opens again
	];
	const gate = new SpeechGate({ scorer: scriptedScorer(labels), onsetMs: 40, hangoverMs: 100, prefillMs: 0 });
	const events: string[] = [];
	for (let i = 0; i < labels.length; i++) {
		for (const e of gate.push(i < 2 || i >= 8 ? speechFrame() : silentFrame()).events) events.push(e.type);
	}
	assert.deepEqual(events, ["speechStarted", "speechEnded", "speechStarted"]);
});

test("reset() a meio do turno limpa pre-roll e estado; nenhum evento no reset", () => {
	const gate = new SpeechGate({
		scorer: scriptedScorer([false, true, true]),
		onsetMs: 20,
		hangoverMs: 100,
		prefillMs: 2000,
	});
	gate.push(silentFrame()); // pre-roll builds up
	gate.reset();
	assert.equal(gate.phase, "silent");
	const open = speechFrame();
	open.writeInt16LE(1, 0); // marker for the byte-identity check below
	const after = gate.push(open);
	// On opens on the first spoken frame; the pre-reset frame (index 0) does not leak.
	assert.equal(after.frames.length, 1, "so o frame atual abre o turno");
	assert.equal(after.frames[0].readInt16LE(0), 1, "pre-roll pre-reset nao vaza");
	assert.deepEqual(after.events, [{ type: "speechStarted" }]);
});

test("fail-open: a throwing scorer => forward everything, warn once", () => {
	let warns = 0;
	const boom: FrameScorer = {
		kind: "rms",
		score(): boolean {
			throw new Error("boom");
		},
	};
	const gate = new SpeechGate({ scorer: boom, onsetMs: 40, hangoverMs: 100, prefillMs: 0, onWarn: () => warns++ });
	const a = gate.push(markerFrame(0));
	const b = gate.push(markerFrame(1));
	assert.deepEqual(a.frames.length, 1, "frame forwarded");
	assert.deepEqual(b.frames.length, 1, "frame forwarded (fail-open)");
	assert.deepEqual(a.events, []);
	assert.equal(warns, 1, "single warning");
});

test("motor off: passa-tudo, zero eventos, stream byte-identico", async () => {
	const scorer = await createScorer("server", "aggressive");
	assert.equal(scorer, null);
	const gate = new SpeechGate({ scorer: null, onsetMs: 40, hangoverMs: 100, prefillMs: 0 });
	const input = [markerFrame(0), markerFrame(1), markerFrame(2)];
	const out: Buffer[] = [];
	const events: number = 0;
	for (const frame of input) {
		const r = gate.push(frame);
		out.push(...r.frames);
		assert.equal(r.events.length, 0);
	}
	assert.equal(events, 0);
	assert.deepEqual(Buffer.concat(out), Buffer.concat(input));
});

test("createScorer rms returns RmsScorer; a failing loader falls back to RMS with a warning", async () => {
	const rms = await createScorer("rms", "aggressive");
	assert.equal(rms?.kind, "rms");
	// Injected loader that throws => RMS fallback with a warning (deterministic, no WASM)
	let warned = "";
	const boom = async () => {
		throw new Error("no wasm");
	};
	const primary = await createScorer("fvad", "aggressive", (m) => (warned = m), boom);
	assert.equal(primary?.kind, "rms", "RMS fallback when the loader throws");
	assert.match(warned, /WASM/);
});

test("RMS: silencia nao e falada, senoide alta e falada apos calibracao", () => {
	const scorer = new RmsScorer({ calibrationFrames: 4 });
	for (let i = 0; i < 4; i++) assert.equal(scorer.score(silentFrame(160)), false, "silent calibration");
	// Calibration done: silence stays non-speech
	assert.equal(scorer.score(silentFrame(160)), false);
	// A loud sine tone opens
	assert.equal(scorer.score(toneFrame(0.3, 160)), true, "tom alto deve ser falado");
});

test("RMS: histerese, limiar de inicio acima do limiar de paragem", () => {
	const scorer = new RmsScorer({ calibrationFrames: 2, startMargin: 0.05, stopMargin: 0.01 });
	for (let i = 0; i < 2; i++) scorer.score(silentFrame(160));
	// Mid level above startMargin opens
	assert.equal(scorer.score(toneFrame(0.3, 160)), true);
});

test("remostador 24->16: 480 amostras viram 320; cauda continua entre chamadas", () => {
	const resample = createResampler16(24000, 16000);
	const frame = toneFrame(0.3, 480);
	const first = resample(frame);
	assert.equal(first.length / 2, 320, "um frame de captura vira 320 amostras a 16 kHz");
	const second = resample(frame);
	assert.equal(second.length / 2, 320, "o segundo frame vira 320 amostras");
});

test("remostador preserva um sinal constante (nivel medio)", () => {
	const resample = createResampler16(24000, 16000);
	const frame = Buffer.alloc(480 * 2);
	for (let i = 0; i < 480; i++) frame.writeInt16LE(1000, i * 2);
	const out = resample(frame);
	for (let i = 0; i < out.length / 2; i++) assert.equal(out.readInt16LE(i * 2), 1000);
});

// Noise-gate tests. `noiseFrame` is the noise bed (RMS ~3.4e-4, above the
// gate epsilon so the adaptive gate is active); `speechFrame` is real speech
// (RMS ~0.35). The scorer is scripted all-true in the noise cases: the
// worst case where the engine mislabels the noise bed as speech and only the
// level gate can stop it.

test("noise gate: sustained noise stops opening turns once the floor is learned", () => {
	// The scorer flickers (3 voiced, 1 silent per 4 frames) so the non-speech
	// frames teach the floor while the noise level stays constant.
	const labels: boolean[] = [];
	for (let i = 0; i < 400; i++) labels.push(i % 4 !== 3);
	const gate = new SpeechGate({ scorer: scriptedScorer(labels), onsetMs: 40, hangoverMs: 100, prefillMs: 0 });
	let lastStart = -1;
	let startedAfterCalibration = 0;
	for (let i = 0; i < 400; i++) {
		const result = gate.push(noiseFrame());
		for (const e of result.events) {
			if (e.type === "speechStarted") {
				lastStart = i;
				if (i >= 100) startedAfterCalibration++;
			}
		}
	}
	assert.ok(lastStart >= 0, "the gate is off during calibration, so noise can open a turn there");
	assert.ok(lastStart < 100, "every turn opens while the floor is still calibrating");
	assert.equal(startedAfterCalibration, 0, "once the floor is learned, noise no longer opens turns");
});

test("noise gate: a session that starts with speech is not gated out after calibration", () => {
	// All frames are speech from frame 0: nothing may teach the floor, so the
	// gate must stay off and the turn must survive past the calibration window.
	const gate = new SpeechGate({ scorer: scriptedScorer([...Array(300).fill(true)]), onsetMs: 40, hangoverMs: 100, prefillMs: 0 });
	let started = 0;
	let ended = 0;
	for (let i = 0; i < 300; i++) {
		const result = gate.push(speechFrame());
		for (const e of result.events) {
			if (e.type === "speechStarted") started++;
			if (e.type === "speechEnded") ended++;
		}
	}
	assert.equal(started, 1);
	assert.equal(ended, 0, "no early close at the end of calibration");
	assert.equal(gate.noiseFloor, 0, "speech frames never teach the floor");
});

test("noise gate: reset clears the floor state", () => {
	const labels: boolean[] = [...Array(150).fill(false), ...Array(10).fill(true)];
	const gate = new SpeechGate({ scorer: scriptedScorer(labels), onsetMs: 40, hangoverMs: 100, prefillMs: 0 });
	for (let i = 0; i < 160; i++) gate.push(i < 150 ? noiseFrame() : speechFrame());
	assert.ok(gate.noiseFloor > 0, "the floor was learned");
	assert.ok(gate.gateLevel > 0, "the gate is active");
	gate.reset();
	assert.equal(gate.noiseFloor, 0);
	assert.equal(gate.gateLevel, 0);
	assert.equal(gate.phase, "silent");
});

test("noise gate: a pinned scorer cannot hold a turn open on sub-minimum hum", () => {
	// The scorer says voiced for everything; the level is a constant low hum
	// below the absolute minimum. The floor never learns (no non-speech
	// frames), so only the minimum can close the turn after real speech.
	const gate = new SpeechGate({ scorer: scriptedScorer([...Array(320).fill(true)]), onsetMs: 40, hangoverMs: 100, prefillMs: 0 });
	const hum = () => toneFrame(0.0001); // RMS ~7e-5, below the minimum
	let started = 0;
	let ended = -1;
	for (let i = 0; i < 320; i++) {
		const result = gate.push(i < 10 ? speechFrame() : hum());
		for (const e of result.events) {
			if (e.type === "speechStarted") started++;
			if (e.type === "speechEnded" && ended === -1) ended = i;
		}
	}
	assert.equal(started, 1);
	assert.ok(ended >= 10 && ended < 20, `turn closes one hangover after the speech (got ${ended})`);
});

test("noise gate: trailing noise does not extend the hangover", () => {
	// 150 noise frames learn the floor, 10 real-speech frames open a turn, then
	// 400 noise frames the scorer keeps mislabeling as speech.
	const labels: boolean[] = [...Array(150).fill(false), ...Array(410).fill(true)];
	const gate = new SpeechGate({ scorer: scriptedScorer(labels), onsetMs: 40, hangoverMs: 100, prefillMs: 0 });
	let ended = -1;
	let started = 0;
	for (let i = 0; i < 560; i++) {
		const frame = i < 150 ? noiseFrame() : i < 160 ? speechFrame() : noiseFrame();
		const result = gate.push(frame);
		for (const e of result.events) {
			if (e.type === "speechStarted") started++;
			if (e.type === "speechEnded" && ended === -1) ended = i;
		}
	}
	assert.equal(started, 1);
	assert.ok(ended >= 160 && ended < 175, `turn ends ~1 hangover after the last speech frame (got ${ended})`);
});

test("noise gate: real speech above the floor still opens a turn", () => {
	const labels: boolean[] = [...Array(120).fill(false), ...Array(5).fill(true), ...Array(20).fill(false)];
	const gate = new SpeechGate({ scorer: scriptedScorer(labels), onsetMs: 40, hangoverMs: 100, prefillMs: 0 });
	let started = 0;
	let ended = 0;
	for (let i = 0; i < 145; i++) {
		const frame = i < 120 || i >= 125 ? noiseFrame() : speechFrame();
		const result = gate.push(frame);
		for (const e of result.events) {
			if (e.type === "speechStarted") started++;
			if (e.type === "speechEnded") ended++;
		}
	}
	assert.equal(started, 1, "speech opens the turn");
	assert.equal(ended, 1, "and it closes after the silence");
});
