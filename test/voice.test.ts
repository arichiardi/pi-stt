/** Voice transcript routing and the delegation controller. */
import assert from "node:assert/strict";
import { register } from "node:module";
import { test } from "node:test";

register("./stub-hooks.mjs", import.meta.url);
import type { SpeechRole, TranscriptSink } from "../src/voice/transcript.ts";
import { routeTranscript, speechPrefix } from "../src/voice/transcript.ts";
import { DelegationController } from "../src/voice/delegation.ts";
import { VOICE_MODES } from "../src/modes.ts";
import { STEER_ACK } from "../src/delegation.ts";

function makeSink() {
	const entries: Array<{ role: SpeechRole; text: string }> = [];
	const messages: string[] = [];
	let editor = "";
	const sink: TranscriptSink = {
		appendEntry: (data) => entries.push(data),
		sendMessage: (content) => messages.push(content),
		setEditorText: (text) => (editor = text),
		getEditorText: () => editor,
	};
	return { sink, entries, messages, getEditor: () => editor };
}

test("dictate: user goes to the editor, agent is dropped", () => {
	const { sink, entries, messages, getEditor } = makeSink();
	routeTranscript("user", "hello there", VOICE_MODES.dictate, sink);
	routeTranscript("user", "more", VOICE_MODES.dictate, sink);
	assert.equal(getEditor(), "hello there more");
	assert.equal(entries.length, 0);
	assert.equal(messages.length, 0);
	routeTranscript("agent", "anything", VOICE_MODES.dictate, sink);
	assert.equal(getEditor(), "hello there more");
});

test("unattended: both speakers become visible session messages", () => {
	const { sink, entries, messages } = makeSink();
	routeTranscript("user", "check the tests", VOICE_MODES.unattended, sink);
	routeTranscript("agent", "on it", VOICE_MODES.unattended, sink);
	assert.deepEqual(messages, ["[USER] check the tests", "[VOICE] on it"]);
	assert.equal(entries.length, 0);
});

test("debug: user becomes a console entry, agent is dropped", () => {
	const { sink, entries, messages } = makeSink();
	routeTranscript("user", "testing one two", VOICE_MODES.debug, sink);
	routeTranscript("agent", "hello", VOICE_MODES.debug, sink);
	assert.deepEqual(entries, [{ role: "user", text: "testing one two" }]);
	assert.equal(messages.length, 0);
});

test("empty transcripts are dropped everywhere", () => {
	for (const spec of Object.values(VOICE_MODES)) {
		const { sink, entries, messages, getEditor } = makeSink();
		routeTranscript("user", "   ", spec, sink);
		assert.equal(entries.length, 0);
		assert.equal(messages.length, 0);
		assert.equal(getEditor(), "");
	}
});

test("speech prefix per speaker", () => {
	assert.equal(speechPrefix("user"), "[USER]");
	assert.equal(speechPrefix("agent"), "[VOICE]");
});

// ---------------------------------------------------------------- delegation

interface Call {
	callId: string;
	text: string;
	respond: boolean;
}

function makeActions(opts: { idle?: boolean; sendError?: boolean } = {}) {
	const calls: Call[] = [];
	const turns: Array<{ text: string; steer: boolean }> = [];
	const working: number[] = [];
	let sent = 0;
	return {
		calls,
		turns,
		working,
		actions: {
			reply: (callId: string, text: string, respond: boolean) => calls.push({ callId, text, respond }),
			sendTurn: (turn: string, steer: boolean) => {
				sent++;
				if (opts.sendError && sent === 1) throw new Error("boom");
				turns.push({ text: turn, steer });
			},
			isIdle: () => opts.idle !== false,
			enterWorking: () => working.push(1),
		},
	};
}

test("delegation off: refusal, response only when the mode speaks", () => {
	const cases: Array<["dictate" | "debug", boolean]> = [
		["dictate", false],
		["debug", true],
	];
	for (const [mode, respond] of cases) {
		const live = makeActions();
		const d = new DelegationController(live.actions);
		d.handle(VOICE_MODES[mode], "c1", "faz X", undefined as any);
		assert.equal(live.turns.length, 0);
		assert.equal(live.working.length, 0);
		assert.equal(live.calls.length, 1);
		assert.equal(live.calls[0].callId, "c1");
		assert.ok(live.calls[0].text.length > 0);
		assert.equal(live.calls[0].respond, respond, `${mode} respond`);
	}
});

test("idle: starts the turn, enters working, marks the call active", () => {
	const live = makeActions({ idle: true });
	const c = new DelegationController(live.actions);
	c.handle(VOICE_MODES.unattended, "c1", "faz X", undefined as any);
	assert.equal(c.active, "c1");
	assert.equal(live.turns.length, 1);
	assert.equal(live.turns[0].steer, false);
	assert.match(live.turns[0].text, /faz X/);
	assert.equal(live.working.length, 1);
	assert.equal(live.calls.length, 0);
});

test("busy: steers with an ack, the original call stays active", () => {
	const live = makeActions({ idle: false });
	const c = new DelegationController(live.actions);
	c.handle(VOICE_MODES.unattended, "c1", "first task", undefined as any);
	c.handle(VOICE_MODES.unattended, "c2", "second task", undefined as any);
	assert.equal(c.active, "c1");
	assert.equal(live.turns.length, 2);
	assert.equal(live.turns[1].steer, true);
	assert.deepEqual(live.calls, [{ callId: "c2", text: STEER_ACK, respond: true }]);
});

test("send failure: clears the call and replies with the error", () => {
	const live = makeActions({ idle: true, sendError: true });
	const c = new DelegationController(live.actions);
	c.handle(VOICE_MODES.unattended, "c1", "x", undefined as any);
	assert.equal(c.active, undefined);
	assert.equal(live.calls.length, 1);
	assert.match(live.calls[0].text, /boom/);
	assert.equal(live.calls[0].respond, true);
});

test("clear() releases the active call", () => {
	const live = makeActions({ idle: true });
	const c = new DelegationController(live.actions);
	c.handle(VOICE_MODES.unattended, "c1", "x", undefined as any);
	assert.equal(c.active, "c1");
	c.clear();
	assert.equal(c.active, undefined);
});
