/** Voice UI tests: phase table, meter scale, wave with history, widget row. */
import assert from "node:assert/strict";
import { register } from "node:module";
import { test } from "node:test";

register("./stub-hooks.mjs", import.meta.url);
const { createVoiceWidget } = await import("../src/ui/widget.ts");
const { PHASES } = await import("../src/ui/phases.ts");
const { statusText } = await import("../src/ui/status.ts");
const { AutoGain, envelope, levelToUnit, meter, wave } = await import("../src/ui/wave.ts");

test("typical speech (RMS 0.02-0.1) produces bars above the floor", () => {
	for (const rms of [0.02, 0.05, 0.1]) assert.ok(levelToUnit(rms) > 0.2, `rms ${rms}`);
});

test("silence stays at the floor and peak reaches the top", () => {
	assert.equal(levelToUnit(0), 0);
	assert.equal(levelToUnit(1), 1);
	assert.equal(meter(0), "▁▁▁▁▁▁▁▁▁▁");
});

test("wave has fixed width and shows history variation", () => {
	const bars = wave([0.1, 0.4, 0.9, 0.2, 0.6, 0.05].map(levelToUnit), 6);
	assert.equal([...bars].length, 6);
	assert.notEqual(new Set([...bars]).size, 1);
});

test("attack rises faster than release", () => {
	assert.ok(envelope(0, 1) - 0 > 0.5);
	assert.ok(1 - envelope(1, 0) < 0.5);
});

test("short history is left-padded with low bars", () => {
	assert.equal(wave([1], 6), "▁▁▁▁▁█");
});

test("auto gain fills the bar with a low mic and zeroes silence", () => {
	const gain = new AutoGain();
	let last = 0;
	for (let i = 0; i < 5; i++) last = gain.unit(0.004);
	assert.ok(last > 0.9, `got ${last}`);
	assert.equal(new AutoGain().unit(0.0005), 0);
});

test("widget discards old wave on mute and does not restore it on unmute", (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	let phase = "listening";
	let level = 0.04;
	const widget = createVoiceWidget(() => ({ phase, speaking: false, takeMicLevel: () => level }))(
		{ requestRender() {} }, { fg: (_color, text) => text },
	);
	try {
		t.mock.timers.tick(300);
		assert.match(widget.render(80)[0], /[▂-█]/);
		phase = "muted";
		level = 0;
		t.mock.timers.tick(30);
		phase = "listening";
		assert.doesNotMatch(widget.render(80)[0], /[▂-█]/);
	} finally { widget.dispose(); }
});

test("single row stays whole within the available width", () => {
	const widget = createVoiceWidget(() => ({ phase: "listening", speaking: false }))(
		{ requestRender() {} }, { fg: (_color, text) => text },
	);
	try {
		const row = widget.render(60)[0];
		assert.ok(row.length <= 60, `row occupies ${row.length} columns`);
	} finally { widget.dispose(); }
});

test("content row plus a blank gap row: dot, phase and bars", () => {
	const widget = createVoiceWidget(() => ({ phase: "listening", speaking: false }))(
		{ requestRender() {} }, { fg: (_color, text) => text },
	);
	try {
		const rows = widget.render(80);
		assert.equal(rows.length, 2);
		assert.equal(rows[1], "", "gap from the editor's Working line");
		assert.match(rows[0], /^● listening  ▁ ▁ ▁ ▁ ▁ ▁ ▁ ▁ ▁ ▁/);
	} finally { widget.dispose(); }
});

test("phase table is the single source for labels and dots", () => {
	assert.equal(Object.keys(PHASES).sort().join(","), "listening,muted,speaking,starting,stopping,working");
	assert.equal(PHASES.listening.label, "listening");
	assert.equal(PHASES.starting.label, "connecting");
	assert.equal(PHASES.muted.dot, "off");
	assert.equal(PHASES.muted.labelColor, "dim");
	assert.equal(PHASES.listening.dot, "on");
	assert.equal(PHASES.listening.barColor, "accent");
});

test("status text follows the phase table", () => {
	const theme = { fg: (_color: string, text: string) => text };
	assert.equal(statusText({ phase: "listening", speaking: false }, theme), "voice ● listening");
	assert.equal(statusText({ phase: "muted", speaking: false }, theme), "voice ○ muted");
	assert.equal(statusText({ phase: "working", speaking: false }, theme), "voice ● delegated");
});
