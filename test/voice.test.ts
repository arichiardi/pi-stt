/** Voice transcript routing and the delegation controller. */
import assert from "node:assert/strict";
import { register } from "node:module";
import { test } from "node:test";

register("./stub-hooks.mjs", import.meta.url);
import type { SpeechRole, TranscriptSink } from "../src/voice/transcript.ts";
import { routeTranscript, speechPrefix } from "../src/voice/transcript.ts";
import { DelegationController } from "../src/voice/delegation.ts";
import { VOICE_MODES } from "../src/modes.ts";
import { parseProviderCaps, resolveModeSpec } from "../src/voice/provider.ts";
import { STEER_ACK } from "../src/delegation.ts";

function makeSink() {
	const entries: Array<{ role: SpeechRole; text: string }> = [];
	const messages: string[] = [];
	const turns: string[] = [];
	let editor = "";
	const sink: TranscriptSink = {
		appendEntry: (data) => entries.push(data),
		sendMessage: (content) => messages.push(content),
		sendTurn: (content) => turns.push(content),
		setEditorText: (text) => (editor = text),
		getEditorText: () => editor,
	};
	return { sink, entries, messages, turns, getEditor: () => editor };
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

test("debug: user becomes a console entry, agent is dropped on the raw spec", () => {
	const { sink, entries, messages } = makeSink();
	routeTranscript("user", "testing one two", VOICE_MODES.debug, sink);
	routeTranscript("agent", "hello", VOICE_MODES.debug, sink);
	assert.deepEqual(entries, [{ role: "user", text: "testing one two" }]);
	assert.equal(messages.length, 0);
});

test("debug: on a resolved text-only spec the agent answer becomes a console entry", () => {
	const { sink, entries, messages } = makeSink();
	const resolved = { ...VOICE_MODES.debug, agentTranscript: "entry" as const };
	routeTranscript("user", "testing one two", resolved, sink);
	routeTranscript("agent", "hello there", resolved, sink);
	assert.deepEqual(entries, [
		{ role: "user", text: "testing one two" },
		{ role: "agent", text: "hello there" },
	]);
	assert.equal(messages.length, 0);
});

test("empty transcripts are dropped everywhere", () => {
	for (const spec of Object.values(VOICE_MODES)) {
		const { sink, entries, messages, turns, getEditor } = makeSink();
		routeTranscript("user", "   ", spec, sink);
		assert.equal(entries.length, 0);
		assert.equal(messages.length, 0);
		assert.equal(turns.length, 0);
		assert.equal(getEditor(), "");
	}
});

test("turn target: the transcript goes to sendTurn, not to session messages", () => {
	const { sink, messages, turns } = makeSink();
	const spec = resolveModeSpec(VOICE_MODES.unattended, parseProviderCaps({ type: "transcription" }));
	assert.equal(spec.userTranscript, "turn");
	routeTranscript("user", "check the tests", spec, sink);
	routeTranscript("agent", "on it", spec, sink);
	assert.deepEqual(turns, ["[USER] check the tests"]);
	assert.deepEqual(messages, ["[VOICE] on it"]);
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
		["debug", false],
	];
	for (const [mode, respond] of cases) {
		const live = makeActions();
		const d = new DelegationController(live.actions);
		d.handle(VOICE_MODES[mode], "c1", "do X", undefined as any);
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
	c.handle(VOICE_MODES.unattended, "c1", "do X", undefined as any);
	assert.equal(c.active, "c1");
	assert.equal(live.turns.length, 1);
	assert.equal(live.turns[0].steer, false);
	assert.match(live.turns[0].text, /do X/);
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

// ---------------------------------------------------------------- state

import { nextView, type ViewEvent, type ViewInput } from "../src/voice/state.ts";
import type { VoiceViewState } from "../src/ui/phases.ts";

const idle: VoiceViewState = { phase: "listening", speaking: false };
const talking: VoiceViewState = { phase: "speaking", speaking: true };

function reduce(view: VoiceViewState, muted: boolean, working: boolean, event: ViewEvent): VoiceViewState {
	return nextView(view, { muted, working } as ViewInput, event);
}

test("view reducer: start and ready", () => {
	assert.deepEqual(reduce(talking, false, false, { type: "start" }), { phase: "starting", speaking: false });
	assert.deepEqual(reduce(idle, false, false, { type: "ready" }), { phase: "listening", speaking: false });
	assert.deepEqual(reduce(idle, true, false, { type: "ready" }), { phase: "muted", speaking: false });
});

test("view reducer: speak and spoken", () => {
	assert.deepEqual(reduce(idle, false, false, { type: "speak" }), { phase: "speaking", speaking: true });
	assert.deepEqual(reduce(talking, false, true, { type: "spoken" }), { phase: "working", speaking: false });
	assert.deepEqual(reduce(talking, true, false, { type: "spoken" }), { phase: "muted", speaking: false });
	assert.deepEqual(reduce(talking, false, false, { type: "spoken" }), { phase: "listening", speaking: false });
});

test("view reducer: interrupt always listens", () => {
	assert.deepEqual(reduce(talking, true, true, { type: "interrupt" }), { phase: "listening", speaking: false });
	assert.deepEqual(reduce(idle, false, false, { type: "interrupt" }), { phase: "listening", speaking: false });
});

test("view reducer: speech stopped keeps speaking and honors working", () => {
	assert.deepEqual(reduce(talking, false, true, { type: "speechStopped" }), { phase: "working", speaking: true });
	assert.deepEqual(reduce(talking, false, false, { type: "speechStopped" }), { phase: "listening", speaking: true });
});

test("view reducer: working and working done", () => {
	assert.deepEqual(reduce(talking, false, false, { type: "working" }), { phase: "working", speaking: true });
	assert.deepEqual(reduce(idle, false, true, { type: "workingDone" }), { phase: "listening", speaking: false });
	assert.deepEqual(reduce(idle, true, true, { type: "workingDone" }), { phase: "muted", speaking: false });
});

test("view reducer: mute and unmute", () => {
	assert.deepEqual(reduce(talking, false, false, { type: "mute" }), { phase: "muted", speaking: true });
	assert.deepEqual(reduce(talking, false, false, { type: "unmute" }), { phase: "speaking", speaking: true });
	assert.deepEqual(reduce(idle, false, false, { type: "unmute" }), { phase: "listening", speaking: false });
});

test("view reducer: stop ends listening", () => {
	assert.deepEqual(reduce(talking, false, false, { type: "stop" }), { phase: "stopping", speaking: false });
	assert.deepEqual(reduce(talking, true, true, { type: "stop" }), { phase: "stopping", speaking: false });
	assert.deepEqual(reduce(idle, false, false, { type: "stop" }), { phase: "stopping", speaking: false });
});

// ---------------------------------------------------------------- commands

import {
	STT_COMMAND,
	STT_COMMAND_ACTIONS,
	completeActions,
	commandDescription,
	usageHint,
} from "../src/voice/commands.ts";
import { isModeAction, resolveSttAction } from "../src/voice/actions.ts";

test("command metadata derives from the mode table", () => {
	assert.equal(STT_COMMAND, "stt-live");
	assert.deepEqual([...STT_COMMAND_ACTIONS], ["start", "dictate", "unattended", "debug", "stop", "mute", "unmute", "status"]);
	assert.equal(
		commandDescription(),
		"Real-time voice (start/dictate | unattended experimental | debug test link | stop | mute | unmute | status)",
	);
	assert.ok(isModeAction("dictate"));
	assert.ok(isModeAction("unattended"));
	assert.ok(isModeAction("debug"));
	assert.equal(isModeAction("start"), false);
	assert.equal(isModeAction("bogus"), false);
	assert.deepEqual(completeActions("st"), [
		{ value: "start", label: "start" },
		{ value: "stop", label: "stop" },
		{ value: "status", label: "status" },
	]);
	assert.deepEqual(completeActions("d"), [{ value: "dictate", label: "dictate" }, { value: "debug", label: "debug" }]);
	assert.equal(
		usageHint("nope"),
		"/stt-live nope: use start, dictate, unattended, debug, stop, mute, unmute, or status (see /stt-settings)",
	);
});

test("resolveSttAction: start when idle, toggle-stop when active", () => {
	// Idle: bare/start and mode arguments start; other actions are not lifecycle.
	assert.deepEqual(resolveSttAction(undefined, false), { kind: "start" });
	assert.deepEqual(resolveSttAction("  ", false), { kind: "start" });
	assert.deepEqual(resolveSttAction("START", false), { kind: "start" });
	assert.deepEqual(resolveSttAction("dictate", false), { kind: "start", mode: "dictate" });
	assert.deepEqual(resolveSttAction("unattended", false), { kind: "start", mode: "unattended" });
	assert.deepEqual(resolveSttAction("stop", false), { kind: "stop" });
	// Active: everything except the dedicated actions is the toggle-stop.
	assert.deepEqual(resolveSttAction(undefined, true), { kind: "stop" });
	assert.deepEqual(resolveSttAction("start", true), { kind: "stop" });
	assert.deepEqual(resolveSttAction("dictate", true), { kind: "stop" });
	assert.deepEqual(resolveSttAction("unattended", true), { kind: "stop" });
	assert.deepEqual(resolveSttAction("STOP", true), { kind: "stop" });
});
