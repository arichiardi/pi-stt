/**
 * Integration of index.ts with a mocked pi contract, realtime socket, microphone and player.
 * Covers the V2 handoff loop (ADR 0002): background_agent, steer, remain_silent,
 * [BACKEND] result + function_call_output + response.create, history without a turn,
 * and the start context.
 * Run: node --test --experimental-strip-types ~/.pi/agent/extensions/voice/tests/integration.test.ts
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { register } from "node:module";
import { afterEach, beforeEach, test } from "node:test";

register("./stub-hooks.mjs", import.meta.url);
const { default: voiceExtension } = await import("../src/index.ts");
const { HANDOFF_COMPLETE_ACK, STEER_ACK } = await import("../src/delegation.ts");
const { SpeechGate } = await import("../src/audio/vad.ts");
type FrameScorer = import("../src/audio/vad.ts").FrameScorer;

type Handler = (event: any, ctx: any) => unknown;

function fakePi() {
	const handlers = new Map<string, Handler[]>();
	const commands = new Map<string, { handler: (args: string, ctx: any) => unknown }>();
	const sent: Array<{ text: string; deliverAs?: string }> = [];
	const custom: Array<{ message: any; options?: any }> = [];
	const entries: Array<{ type: string; data: any }> = [];
	return {
		sent,
		custom,
		entries,
		on(name: string, handler: Handler) {
			handlers.set(name, [...(handlers.get(name) ?? []), handler]);
			return () => {};
		},
		registerCommand(name: string, def: { handler: (args: string, ctx: any) => unknown }) {
			commands.set(name, def);
		},
		registerEntryRenderer() {},
		registerMarkdownTransformer() {},
		registerMessageRenderer() {},
		registerShortcut() {},
		appendEntry(type: string, data: any) {
			entries.push({ type, data });
		},
		sendUserMessage(text: string, options?: { deliverAs?: string }) {
			sent.push({ text, deliverAs: options?.deliverAs });
		},
		sendMessage(message: any, options?: any) {
			custom.push({ message, options });
		},
		async emit(name: string, event: any, ctx: any) {
			for (const handler of handlers.get(name) ?? []) await handler(event, ctx);
		},
		command(name: string) {
			return commands.get(name)!;
		},
	};
}

const theme = { fg: (_color: string, text: string) => text };
const flush = () => new Promise((resolve) => setImmediate(resolve));

let savedKey: string | undefined;
let savedAgentDir: string | undefined;
let savedSttDir: string | undefined;
let agentDirTemp: string | undefined;
beforeEach(() => {
	savedKey = process.env.OPENAI_API_KEY;
	process.env.OPENAI_API_KEY = "sk-test-redacted";
	// Isolate config: point agentDir at an empty temp dir so the real stt.json is not read.
	savedAgentDir = process.env.PI_CODING_AGENT_DIR;
	savedSttDir = process.env.PI_STT_AGENT_DIR;
	agentDirTemp = mkdtempSync(`${tmpdir()}/pi-stt-test-`);
	process.env.PI_CODING_AGENT_DIR = agentDirTemp;
	// `PI_STT_AGENT_DIR` wins over the pi dir; clear it so a stray env (or a
	// leaked debugEnv) cannot point the config at the real stt.json.
	delete process.env.PI_STT_AGENT_DIR;
});
afterEach(() => {
	if (savedKey === undefined) delete process.env.OPENAI_API_KEY;
	else process.env.OPENAI_API_KEY = savedKey;
	if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
	if (savedSttDir === undefined) delete process.env.PI_STT_AGENT_DIR;
	else process.env.PI_STT_AGENT_DIR = savedSttDir;
	if (agentDirTemp) rmSync(agentDirTemp, { recursive: true, force: true });
	agentDirTemp = undefined;
});

function setup(branch: any[] = [], overrides: Record<string, any> = {}) {
	const pi = fakePi();
	let playerStops = 0;
	let handlers: any;
	let recorderHandlers: any;
	const notified: [string, string?][] = [];
	const socket = {
		sent: [] as any[],
		transport: { impl: "ws", authMode: "header" },
		isOpen: () => true,
		send(data: string) {
			const parsed = JSON.parse(data);
			socket.sent.push(parsed);
			if (parsed.type === "session.update")
				queueMicrotask(() => server({ type: "session.updated", ...(overrides.sessionEcho ? { session: overrides.sessionEcho } : {}) }));
		},
		close() {},
	};
	const openSocket = async (options: any) => {
		handlers = options.handlers;
		setImmediate(() => options.handlers.onOpen());
		return socket;
	};
	const server = (event: Record<string, unknown>) => handlers.onMessage(JSON.stringify(event));
	const ctx = {
		mode: "tui",
		cwd: "/work/projeto",
		idle: true,
		isIdle() {
			return this.idle;
		},
		sessionManager: { getBranch: () => branch },
		ui: {
			theme,
			notify(message: string, level?: string) {
				notified.push([message, level]);
				if (globalThis.__VOICE_DEBUG__) console.log("NOTIFY", level, message);
			},
			setStatus() {},
			setWidget() {},
			custom() {},
			editorText: "",
			getEditorText() {
				return this.editorText;
			},
			setEditorText(text: string) {
				this.editorText = text;
			},
		},
	};
	voiceExtension(pi as any, {
		openSocket,
		openEcho: async () => ({ capture: {}, playback: {}, close: async () => {} }),
		createRecorder: (handlers: any) => {
			recorderHandlers = handlers;
			return { start() {}, stop() {}, setMuted() {} } as any;
		},
		createPlayer: () => ({ write() {}, stop() { playerStops++; }, dispose() {} }) as any,
		...overrides,
	} as any);
	return {
		pi,
		socket,
		server,
		ctx,
		notified,
		get playerStops() {
			return playerStops;
		},
		micFrame: (frame: Buffer) => recorderHandlers.onFrame(frame),
	};
}

async function startVoice(env: ReturnType<typeof setup>) {
	await env.pi.command("stt-live").handler("start", env.ctx);
	await flush();
}

const transcript = (text: string) => ({
	type: "conversation.item.input_audio_transcription.completed",
	transcript: text,
});

const backgroundAgent = (callId: string, prompt: string) => ({
	type: "response.function_call_arguments.done",
	name: "background_agent",
	call_id: callId,
	arguments: JSON.stringify({ prompt }),
});

const messagesOf = (socket: { sent: any[] }) =>
	socket.sent.filter((e) => e.type !== "session.update" && e.item?.role !== "developer");

test("unattended start sends the unattended prompt, with startup context in instructions and no developer item", async () => {
	const env = setup([
		{ type: "message", message: { role: "user", content: "corrige o teste do parser" } },
		{ type: "message", message: { role: "assistant", content: [{ type: "text", text: "feito" }] } },
	]);
	await env.pi.command("stt-live").handler("unattended", env.ctx);
	await flush();
	const update = env.socket.sent.find((e) => e.type === "session.update");
	assert.match(update.session.instructions, /## Role & Identity/);
	assert.match(update.session.instructions, /Working directory: \/work\/projeto/);
	assert.match(update.session.instructions, /\[USER\] corrige o teste do parser/);
	// No language in the test config: the default carries no language section.
	assert.doesNotMatch(update.session.instructions, /## Language & Length/);
	assert.doesNotMatch(update.session.instructions, /Realtime conversation started\./);
	// the API rejects an item with role developer in a realtime session
	assert.equal(env.socket.sent.find((e) => e.item?.role === "developer"), undefined);
});

test("idle background_agent starts the turn with a delegation envelope, no output yet", async () => {
	const env = setup();
	await env.pi.command("stt-live").handler("unattended", env.ctx);
	await flush();
	env.server(backgroundAgent("call_1", "lista os arquivos do pacote"));
	assert.equal(env.pi.sent.length, 1);
	assert.match(env.pi.sent[0].text, /<realtime_delegation>\n {2}<input>lista os arquivos do pacote<\/input>/);
	assert.equal(env.pi.sent[0].deliverAs, undefined);
	assert.equal(messagesOf(env.socket).length, 0);
});

test("run end returns [BACKEND], function_call_output and response.create in that order", async () => {
	const env = setup();
	await env.pi.command("stt-live").handler("unattended", env.ctx);
	await flush();
	env.server(backgroundAgent("call_1", "do X"));
	await env.pi.emit("agent_end", { messages: [{ role: "assistant", content: [{ type: "text", text: "X feito." }] }] }, env.ctx);
	const [backend, output, create] = messagesOf(env.socket);
	assert.equal(backend.item.content[0].text, "[BACKEND] X feito.");
	assert.deepEqual(output, {
		type: "conversation.item.create",
		item: { type: "function_call_output", call_id: "call_1", output: HANDOFF_COMPLETE_ACK },
	});
	assert.deepEqual(create, { type: "response.create" });
});

test("background_agent with busy agent becomes steer and receives the ack for that call", async () => {
	const env = setup();
	await env.pi.command("stt-live").handler("unattended", env.ctx);
	await flush();
	env.server(backgroundAgent("call_1", "do X"));
	env.ctx.idle = false;
	env.server(backgroundAgent("call_2", "and also Y"));
	assert.equal(env.pi.sent[1].deliverAs, "steer");
	const output = messagesOf(env.socket).find((e) => e.type === "conversation.item.create" && e.item.call_id === "call_2");
	assert.equal(output.item.output, STEER_ACK);
	// One run end completes the original call, not the steer.
	await env.pi.emit("agent_end", { messages: [] }, env.ctx);
	const completions = messagesOf(env.socket).filter((e) => e.item?.output === HANDOFF_COMPLETE_ACK);
	assert.deepEqual(completions.map((e) => e.item.call_id), ["call_1"]);
});

test("remain_silent returns empty output and does not request a response", async () => {
	const env = setup();
	await startVoice(env);
	env.server({ type: "response.function_call_arguments.done", name: "remain_silent", call_id: "call_s", arguments: "{}" });
	const [output] = messagesOf(env.socket);
	assert.deepEqual(output.item, { type: "function_call_output", call_id: "call_s", output: "" });
	assert.equal(messagesOf(env.socket).some((e) => e.type === "response.create"), false);
});

test("unattended: user speech goes to pi history without triggering a turn", async () => {
	const env = setup();
	await env.pi.command("stt-live").handler("unattended", env.ctx);
	await flush();
	env.server(transcript("explain the audio module"));
	assert.equal(env.pi.sent.length, 0, "nenhum turno iniciado pela fala");
	assert.equal(env.pi.custom.length, 1);
	assert.equal(env.pi.custom[0].message.content, "[USER] explain the audio module");
	assert.equal(env.pi.custom[0].message.display, true, "visivel no console");
	assert.equal(env.pi.custom[0].options, undefined, "sem triggerTurn");
	assert.equal(env.pi.entries.length, 0, "no mic line in the console");
});

test("unattended: assistant transcript is appended to pi history as [VOICE]", async () => {
	const env = setup();
	await env.pi.command("stt-live").handler("unattended", env.ctx);
	await flush();
	env.server({ type: "response.output_audio_transcript.done", transcript: "I will fix the parser now" });
	assert.equal(env.pi.sent.length, 0, "nenhum turno iniciado pela fala");
	assert.equal(env.pi.custom.length, 1);
	assert.equal(env.pi.custom[0].message.content, "[VOICE] I will fix the parser now");
	assert.equal(env.pi.custom[0].message.display, true, "visivel no console");
	assert.equal(env.pi.entries.length, 0, "no speaker line in the console");
});

test("dictate (default): speech lands in the editor, nothing reaches pi", async () => {
	const env = setup();
	await startVoice(env);
	const update = env.socket.sent.find((e) => e.type === "session.update");
	assert.match(update.session.instructions, /Dictation mode/);
	assert.deepEqual(update.session.output_modalities, ["text"]);
	assert.deepEqual(update.session.tools, []);
	env.server(transcript("fix the parser"));
	assert.equal(env.ctx.ui.editorText, "fix the parser");
	env.server(transcript("and run the tests"));
	assert.equal(env.ctx.ui.editorText, "fix the parser and run the tests");
	assert.equal(env.pi.custom.length, 0, "dictate: no message to pi");
	assert.equal(env.pi.entries.length, 0);
	assert.equal(env.pi.sent.length, 0);
	assert.ok(!env.socket.sent.some((e) => e.type === "response.create"), "dictate: never answers");
});

test("a bare /stt-live while active stops the session (toggle)", async () => {
	const env = setup();
	await startVoice(env);
	await env.pi.command("stt-live").handler("", env.ctx);
	assert.ok(
		env.notified.some(([m, level]) => level === "info" && /voice session stopped/.test(m)),
		"notifies the stop",
	);
	// After the teardown nothing routes: a late server event is dropped.
	env.server(transcript("late after stop"));
	assert.equal(env.pi.custom.length, 0, "nothing reaches pi after the stop");
	assert.equal(env.ctx.ui.editorText, "", "no transcript routing after stop");
});

test("a mode argument while active stops instead of restarting", async () => {
	const env = setup();
	await startVoice(env);
	await env.pi.command("stt-live").handler("unattended", env.ctx);
	assert.ok(
		env.notified.some(([m, level]) => level === "info" && /voice session stopped/.test(m)),
		"the toggle stops the current dictate session",
	);
	assert.ok(
		env.notified.some(([m, level]) => level === "info" && /stopped/.test(m)),
		"the toggle stops the current dictate session",
	);
	const update = env.socket.sent.find((e) => e.type === "session.update");
	assert.match(update.session.instructions, /Dictation mode/, "no unattended session was started");
	env.server(transcript("hello"));
	assert.equal(env.pi.custom.length, 0, "nothing reaches pi after the stop");
});

test("debug opens a transcription session: the user's words come back as a mic line", async () => {
	const { env, teardown } = debugEnv();
	try {
		await env.pi.command("stt-live").handler("debug", env.ctx);
		await flush();
		// session.update requests an ASR session (transcription), not a conversation
		const update = env.socket.sent.find((e) => e.type === "session.update");
		assert.equal(update.session.type, "transcription");
		assert.deepEqual(update.session.audio.input.transcription, { language: "en" });
		assert.equal(update.session.audio.output, undefined, "no output in an ASR session");
		assert.equal(update.session.tools, undefined);
		assert.equal(update.session.instructions, undefined);
		// the client VAD commit triggers the transcription, and requests no response
		pushMic(env, [true, true, false, false, false]);
		const types = env.socket.sent.map((e) => e.type);
		const appendIdx = types.indexOf("input_audio_buffer.append");
		const commitIdx = types.indexOf("input_audio_buffer.commit");
		assert.ok(appendIdx >= 0, "audio forwarded");
		assert.ok(commitIdx > appendIdx, "commit after the appends");
		assert.ok(!types.includes("response.create"), "transcription session: no response.create");
		// the gateway transcribes the committed turn; it becomes a mic line, nothing reaches pi
		env.server(transcript("explain the audio module"));
		assert.deepEqual(env.pi.entries.map((e) => [e.data.role, e.data.text]), [["user", "explain the audio module"]]);
		assert.equal(env.pi.custom.length, 0, "debug: no message to pi");
		assert.equal(env.pi.sent.length, 0);
	} finally {
		teardown();
	}
});

test("debug transcription does not request a response when the gateway echoes a conversation", async () => {
	const { env, teardown } = debugEnv(
		[true, true, false, false, false],
		{ type: "realtime", model: "liquid/LFM3-Audio-2B", audio: { output: {} } },
	);
	try {
		await env.pi.command("stt-live").handler("debug", env.ctx);
		await flush();
		const update = env.socket.sent.find((e) => e.type === "session.update");
		assert.equal(update.session.type, "transcription", "still an ASR session");
		// a commit must not trigger a model answer, whatever the gateway echoed
		pushMic(env, [true, true, false, false, false]);
		const types = env.socket.sent.map((e) => e.type);
		const commitIdx = types.indexOf("input_audio_buffer.commit");
		assert.ok(commitIdx >= 0, "commit sent");
		assert.ok(!types.includes("response.create"), "no response.create after the commit");
		// the gateway transcribes the committed turn; it becomes a mic line
		env.server(transcript("explain the audio module"));
		assert.deepEqual(env.pi.entries.map((e) => [e.data.role, e.data.text]), [["user", "explain the audio module"]]);
		assert.equal(env.pi.custom.length, 0, "debug: no message to pi");
		assert.equal(env.pi.sent.length, 0);
	} finally {
		teardown();
	}
});

test("mode resets after stop: the next session is dictate (default)", async () => {
	const env = setup();
	await env.pi.command("stt-live").handler("debug", env.ctx);
	await flush();
	await env.pi.command("stt-live").handler("stop", env.ctx);
	await startVoice(env);
	env.server(transcript("explain the audio module"));
	assert.equal(env.pi.entries.length, 0, "dictate: no mic line");
	assert.equal(env.pi.custom.length, 0, "dictate: no message to pi");
	assert.equal(env.ctx.ui.editorText, "explain the audio module");
});


test("mic waveform tolerates a tick without a frame and decays when capture stops", async (t) => {
 const env = setup();
 let widget: any;
 t.mock.timers.enable({ apis: ["Date", "setInterval"], now: 1000 });
 env.ctx.ui.setWidget = (_key: any, factory: any) => {
  widget?.dispose();
  widget = factory?.({ requestRender() {} }, theme);
 };
 try {
  await startVoice(env);
  const frame = Buffer.alloc(960);
  for (let i = 0; i < frame.length; i += 2) frame.writeInt16LE(1300, i);
  env.micFrame(frame);
  t.mock.timers.tick(60);
  assert.match(widget.render(80)[0], /[▂-█]/);
  t.mock.timers.tick(1800);
  assert.doesNotMatch(widget.render(80)[0], /[▂-█]/);
 } finally {
  await env.pi.command("stt-live").handler("stop", env.ctx);
  widget?.dispose();
 }
});

// ------------------------------------------------------------------ client VAD

/** Scripted scorer: 2 calls per capture frame; label = labels[frame]. */
function scriptedScorer(labels: boolean[]): FrameScorer {
	let calls = 0;
	return {
		kind: "rms",
		score() {
			const idx = Math.floor(calls / 2);
			calls++;
			return labels[idx] ?? false;
		},
	};
}

const vadGate = (labels: boolean[]) => ({
	createScorer: async () => scriptedScorer(labels),
	createGate: (options: any) => new SpeechGate({ ...options, onsetMs: 20, hangoverMs: 40, prefillMs: 0 }),
});

/** 20 ms capture frame (960 bytes) with real speech energy: 220 Hz at RMS ~0.35. */
function spokenFrame(): Buffer {
	const frame = Buffer.alloc(960);
	for (let i = 0; i < 480; i++) frame.writeInt16LE(Math.round(16384 * Math.sin((2 * Math.PI * 220 * i) / 24000)), i * 2);
	return frame;
}

/** Pushes one capture frame per scripted label: speech energy on the voiced ones, silence on the rest. */
const pushMic = (env: any, labels: boolean[]) => {
	for (const voiced of labels) env.micFrame(voiced ? spokenFrame() : Buffer.alloc(960));
};

/** Like `setup` but with an fvad (client VAD) config, a scripted scorer, and a configurable gateway echo. */
function debugEnv(
	labels: boolean[] = [true, true, false, false, false],
	session: Record<string, unknown> = {
		type: "transcription",
		object: "realtime.transcription_session",
		audio: { input: { transcription: { model: "liquid/LFM3-Audio-2B", language: "en" } } },
	},
	extra: Record<string, unknown> = {},
) {
	const dir = mkdtempSync(`${tmpdir()}/pi-stt-debug-`);
	mkdirSync(join(dir, "ar-llm"), { recursive: true });
	writeFileSync(
		join(dir, "ar-llm", "stt.json"),
		JSON.stringify({
			providers: {
				openai: {
					model: "gpt-realtime-2.1-mini",
					voice: "marin",
					language: "en",
					vad: { engine: "fvad", mode: "normal", onsetMs: 20, hangoverMs: 40, prefillMs: 0 },
					muteOnStart: false,
					...extra,
				},
			},
		}, null, "\t"),
	);
	process.env.PI_STT_AGENT_DIR = dir;
	const env = setup([], { ...vadGate(labels), sessionEcho: session });
	return {
		env,
		teardown: () => {
			process.env.PI_STT_AGENT_DIR = undefined;
			rmSync(dir, { recursive: true, force: true });
		},
	};
}

test("debug with debugResponds opens a text-only conversation and prints the answer", async () => {
	const { env, teardown } = debugEnv(
		[true, true, false, false, false],
		{ type: "realtime", model: "liquid/LFM3-Audio-2B", audio: { output: {} } },
		{ debugResponds: true },
	);
	try {
		await env.pi.command("stt-live").handler("debug", env.ctx);
		await flush();
		const update = env.socket.sent.find((e) => e.type === "session.update");
		assert.equal(update.session.type, "realtime", "responds: a conversation session");
		assert.deepEqual(update.session.output_modalities, ["text"]);
		// the client VAD commit requests the (text) answer
		pushMic(env, [true, true, false, false, false]);
		const types = env.socket.sent.map((e) => e.type);
		const commitIdx = types.indexOf("input_audio_buffer.commit");
		const createIdx = types.indexOf("response.create");
		assert.ok(commitIdx >= 0, "commit sent");
		assert.ok(createIdx > commitIdx, "response.create after the commit");
		// the model's text answer prints as a console line, nothing reaches pi
		env.server({ type: "response.output_text.done", text: "link works" });
		assert.deepEqual(env.pi.entries.map((e) => [e.data.role, e.data.text]), [["agent", "link works"]]);
		assert.equal(env.pi.sent.length, 0);
		assert.equal(env.pi.custom.length, 0);
	} finally {
		teardown();
	}
});

test("client vad: appends, then commit, then response.create in order", async () => {
	const env = setup([], vadGate([true, true, false, false, false]));
	await env.pi.command("stt-live").handler("unattended", env.ctx);
	await flush();
	pushMic(env, [true, true, false, false, false]);
	const types = env.socket.sent.map((e) => e.type);
	const appendIdx = types.indexOf("input_audio_buffer.append");
	const commitIdx = types.indexOf("input_audio_buffer.commit");
	const createIdx = types.indexOf("response.create");
	assert.ok(appendIdx >= 0, "audio forwarded");
	assert.ok(commitIdx > appendIdx, "commit after the appends");
	assert.ok(createIdx > commitIdx, "response.create after the commit");
});

test("client vad: local barge-in stops the player at speech start", async () => {
	const env = setup([], vadGate([true, true]));
	await startVoice(env);
	const before = env.playerStops;
	pushMic(env, [true, true]); // onset reached => speechStarted => player.stop()
	assert.equal(env.playerStops, before + 1, "player stopped by the local gate");
});

test("dictate on a gateway without input transcription re-requests an ASR session", async () => {
	const env = setup(
		[],
		{
			...vadGate([true, true, false, false, false]),
			// pelagic-ai style echo: `audio.input` present, `transcription` dropped
			sessionEcho: {
				type: "realtime",
				model: "liquid/LFM3-Audio-2B",
				audio: {
					input: { format: { type: "audio/pcm", rate: 24000 }, turn_detection: null },
					output: { format: { type: "audio/pcm", rate: 24000 }, voice: "female" },
				},
			},
		},
	);
	await startVoice(env);
	const updates = env.socket.sent.filter((e) => e.type === "session.update");
	assert.equal(updates.length, 2, "the session is re-requested after the caps");
	assert.equal(updates[1].session.type, "transcription", "the fallback is an ASR session");
	assert.equal(updates[1].session.tools, undefined, "no tools in the ASR session");
	// the committed turn is transcribed and lands in the editor
	pushMic(env, [true, true, false, false, false]);
	env.server(transcript("explain the audio module"));
	assert.equal(env.ctx.ui.editorText, "explain the audio module");
	// the fallback is calm: an info note that pi-stt adapts the model
	const note = env.notified.find(([, level]) => level === "info");
	assert.ok(note, "a note is shown");
	assert.match(note[0], /is not a speech-to-text \(ASR\) model/);
	assert.match(note[0], /pi-stt adapts it for this session/);
	assert.equal(env.notified.some(([, level]) => level === "warning"), false, "no warning for dictate");
});

test("unattended on an ASR gateway that echoes audio output never requests a response", async () => {
	// higgs-audio-v3-stt: the gateway opens a transcription session and echoes
	// `audio.output` (so `speaks` is true), but pi-stt does not support the
	// model talking back yet, so the commit must not request a response.
	const env = setup(
		[],
		{
			...vadGate([true, true, false, false, false]),
			sessionEcho: {
				type: "transcription",
				object: "realtime.transcription_session",
				audio: { input: { transcription: { model: "bosonai/higgs-audio-v3-stt" } }, output: {} },
			},
		},
	);
	await env.pi.command("stt-live").handler("unattended", env.ctx);
	await flush();
	pushMic(env, [true, true, false, false, false]);
	const types = env.socket.sent.map((e) => e.type);
	const commitIdx = types.indexOf("input_audio_buffer.commit");
	assert.ok(commitIdx >= 0, "commit sent");
	assert.ok(!types.includes("response.create"), "no response.create against an ASR session");
	// the spoken-answer capability is echoed but unsupported: the user is told
	assert.ok(
		env.notified.some(([m, level]) => level === "warning" && /can talk back/.test(m) && /does not support spoken answers/.test(m)),
		"warns that spoken answers are not supported",
	);
	// the user's words still reach the pi agent as a turn
	env.server(transcript("explain the audio module"));
	assert.equal(env.pi.custom.length, 1, "the transcript triggers an agent turn");
	assert.equal(env.pi.custom[0].message.content, "[USER] explain the audio module");
	assert.deepEqual(env.pi.custom[0].options, { triggerTurn: true });
});

test("dictate on a conversation gateway without audio output does not re-request the session", async () => {
	// The text-only re-request is for modes that request a spoken response;
	// dictate already opens a text-only conversation and stays unchanged.
	const env = setup(
		[],
		{
			...vadGate([true, true, false, false, false]),
			sessionEcho: { type: "realtime", model: "bosonai/higgs-audio-v3-stt" },
		},
	);
	await startVoice(env);
	const updates = env.socket.sent.filter((e) => e.type === "session.update");
	assert.equal(updates.length, 1, "dictate does not re-request the session");
	assert.deepEqual(updates[0].session.output_modalities, ["text"]);
	assert.equal(env.notified.length, 1, "no note: the session already asks for text only");
	assert.equal(env.notified[0][1], "info");
	assert.match(env.notified[0][0], /^dictate ·/);
});

test("unattended on a silent gateway without input transcription re-requests a transcription session", async () => {
	// higgs-audio-v3-stt conversation echo: `audio.input` present, `transcription`
	// dropped, no `audio.output`. The server only ASRs committed audio in a
	// transcription session, and the model cannot mediate (it can only echo
	// the words back as a reply), so the session is re-requested as
	// transcription - the voxtral path: every committed turn is transcribed
	// and the words reach the agent as a turn.
	const env = setup(
		[],
		{
			...vadGate([true, true, false, false, false]),
			sessionEcho: {
				type: "realtime",
				model: "bosonai/higgs-audio-v3-stt",
				audio: { input: { format: { type: "audio/pcm", rate: 24000 }, turn_detection: null } },
			},
		},
	);
	await env.pi.command("stt-live").handler("unattended", env.ctx);
	await flush();
	const updates = env.socket.sent.filter((e) => e.type === "session.update");
	assert.equal(updates.length, 2, "the session is re-requested after the caps");
	assert.equal(updates[1].session.type, "transcription", "the fallback is an ASR session");
	assert.deepEqual(updates[1].session.audio.input.transcription, {});
	// the commit closes the turn; a transcription session never responds
	pushMic(env, [true, true, false, false, false]);
	const types = env.socket.sent.map((e) => e.type);
	const commitIdx = types.indexOf("input_audio_buffer.commit");
	assert.ok(commitIdx >= 0, "commit sent");
	assert.ok(!types.includes("response.create"), "transcription session: no response.create");
	// the words reach the agent as a turn, transcribed server-side
	assert.ok(env.notified.some(([m, level]) => level === "info" && /transcribes your words/.test(m)));
	env.server(transcript("explain the audio module"));
	assert.equal(env.pi.custom.length, 1, "the transcript triggers an agent turn");
	assert.equal(env.pi.custom[0].message.content, "[USER] explain the audio module");
	assert.deepEqual(env.pi.custom[0].options, { triggerTurn: true });
});

test("unattended on a speaking gateway without input transcription keeps the conversation", async () => {
	// LFM3 echo: `audio.output` present, `transcription` absent. The model
	// hears the audio directly and mediates (ADR 0011), so the session is
	// not re-requested: no transcription switch, no text-only fallback.
	const env = setup(
		[],
		{
			...vadGate([true, true, false, false, false]),
			sessionEcho: {
				type: "realtime",
				model: "liquid/LFM3-Audio-2B",
				audio: {
					input: { format: { type: "audio/pcm", rate: 24000 }, turn_detection: null },
					output: { format: { type: "audio/pcm", rate: 24000 }, voice: "female" },
				},
			},
		},
	);
	await env.pi.command("stt-live").handler("unattended", env.ctx);
	await flush();
	const updates = env.socket.sent.filter((e) => e.type === "session.update");
	assert.equal(updates.length, 1, "no re-request: the model mediates in the conversation");
	assert.equal(updates[0].session.type, "realtime");
});

test("vad off (default): no commit, appends continue (regression)", async () => {
	const env = setup(); // createScorer default => off => null => pass-through gate
	await startVoice(env);
	for (let k = 0; k < 10; k++) env.micFrame(Buffer.alloc(960));
	const types = env.socket.sent.map((e) => e.type);
	assert.ok(types.includes("input_audio_buffer.append"));
	assert.ok(!types.includes("input_audio_buffer.commit"), "off: nunca commit");
});

test("vad: a failing scorer loader falls back and keeps audio flowing", async () => {
	let warned = "";
	const env = setup([], {
		createScorer: async (_e: any, _m: any, onWarn: (m: string) => void) => {
			onWarn("WASM indisponivel");
			return scriptedScorer([true, true, true]);
		},
		createGate: (options: any) => new SpeechGate({ ...options, onsetMs: 20, hangoverMs: 40, prefillMs: 0 }),
	});
	await startVoice(env);
	pushMic(env, [true, true, true]);
	assert.ok(env.socket.sent.some((e) => e.type === "input_audio_buffer.append"), "audio continua");
});
