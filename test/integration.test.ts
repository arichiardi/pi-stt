/**
 * Integration of index.ts with a mocked pi contract, realtime socket, microphone and player.
 * Covers the V2 handoff loop (ADR 0002): background_agent, steer, remain_silent,
 * [BACKEND] result + function_call_output + response.create, history without a turn,
 * and the start context.
 * Run: node --test --experimental-strip-types ~/.pi/agent/extensions/voice/tests/integration.test.ts
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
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
let agentDirTemp: string | undefined;
beforeEach(() => {
	savedKey = process.env.OPENAI_API_KEY;
	process.env.OPENAI_API_KEY = "sk-test-redacted";
	// Isolate config: point agentDir at an empty temp dir so the real stt.json is not read.
	savedAgentDir = process.env.PI_CODING_AGENT_DIR;
	agentDirTemp = mkdtempSync(`${tmpdir()}/pi-stt-test-`);
	process.env.PI_CODING_AGENT_DIR = agentDirTemp;
});
afterEach(() => {
	if (savedKey === undefined) delete process.env.OPENAI_API_KEY;
	else process.env.OPENAI_API_KEY = savedKey;
	if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
	if (agentDirTemp) rmSync(agentDirTemp, { recursive: true, force: true });
	agentDirTemp = undefined;
});

function setup(branch: any[] = [], overrides: Record<string, any> = {}) {
	const pi = fakePi();
	let playerStops = 0;
	let handlers: any;
	let recorderHandlers: any;
	const socket = {
		sent: [] as any[],
		transport: { impl: "ws", authMode: "header" },
		isOpen: () => true,
		send(data: string) {
			const parsed = JSON.parse(data);
			socket.sent.push(parsed);
			if (parsed.type === "session.update") queueMicrotask(() => server({ type: "session.updated" }));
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

test("unattended start envia o backend prompt, com realtime_start em instructions e sem item developer", async () => {
	const env = setup([
		{ type: "message", message: { role: "user", content: "corrige o teste do parser" } },
		{ type: "message", message: { role: "assistant", content: [{ type: "text", text: "feito" }] } },
	]);
	await env.pi.command("stt-live").handler("unattended", env.ctx);
	await flush();
	const update = env.socket.sent.find((e) => e.type === "session.update");
	assert.match(update.session.instructions, /## Identity, tone, and role/);
	assert.match(update.session.instructions, /Working directory: \/work\/projeto/);
	assert.match(update.session.instructions, /\[USER\] corrige o teste do parser/);
	assert.match(update.session.instructions, /Realtime conversation started\./);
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

test("fim do run devolve [BACKEND], function_call_output e response.create nessa ordem", async () => {
	const env = setup();
	await env.pi.command("stt-live").handler("unattended", env.ctx);
	await flush();
	env.server(backgroundAgent("call_1", "faz X"));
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
	env.server(backgroundAgent("call_1", "faz X"));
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
	assert.equal(env.pi.entries.length, 0, "sem linha de mic no console");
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
	assert.equal(env.pi.entries.length, 0, "sem linha de speaker no console");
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
	assert.equal(env.pi.custom.length, 0, "dictate: sem mensagem para pi");
	assert.equal(env.pi.entries.length, 0);
	assert.equal(env.pi.sent.length, 0);
	assert.ok(!env.socket.sent.some((e) => e.type === "response.create"), "dictate: nunca responde");
});

test("starting a mode with an active session asks to stop first", async () => {
	const env = setup();
	await startVoice(env);
	await env.pi.command("stt-live").handler("unattended", env.ctx);
	env.server(transcript("hello"));
	assert.equal(env.pi.custom.length, 0, "sessao continua em dictate");
	assert.equal(env.ctx.ui.editorText, "hello");
});

test("debug starts a test session: mic line for the user, nothing reaches pi", async () => {
	const env = setup();
	await env.pi.command("stt-live").handler("debug", env.ctx);
	await flush();
	// instructions: debug note, no startup context (clean conversation)
	const update = env.socket.sent.find((e) => e.type === "session.update");
	assert.match(update.session.instructions, /Debug mode: the backend agent is not connected/);
	assert.doesNotMatch(update.session.instructions, /Working directory/);
	// user speech: mic line only, no pi message
	env.server(transcript("explain the audio module"));
	assert.deepEqual(env.pi.entries.map((e) => [e.data.role, e.data.text]), [["user", "explain the audio module"]]);
	assert.equal(env.pi.custom.length, 0, "debug: sem mensagem para pi");
	assert.equal(env.pi.sent.length, 0);
	// agent speech: no line, no message
	env.server({ type: "response.output_audio_transcript.done", transcript: "on it" });
	assert.equal(env.pi.entries.length, 1);
	assert.equal(env.pi.custom.length, 0);
	// background_agent: stays on the realtime endpoint, no pi turn
	env.server(backgroundAgent("call_d", "faz X"));
	assert.equal(env.pi.sent.length, 0, "debug: sem turno em pi");
	const output = messagesOf(env.socket).find((e) => e.type === "conversation.item.create" && e.item.call_id === "call_d");
	assert.match(output.item.output, /Debug mode/);
	assert.ok(env.socket.sent.some((e) => e.type === "response.create"), "modelo responde por voz");
});

test("mode resets after stop: the next session is dictate (default)", async () => {
	const env = setup();
	await env.pi.command("stt-live").handler("debug", env.ctx);
	await flush();
	await env.pi.command("stt-live").handler("stop", env.ctx);
	await startVoice(env);
	env.server(transcript("explain the audio module"));
	assert.equal(env.pi.entries.length, 0, "dictate: sem linha de mic");
	assert.equal(env.pi.custom.length, 0, "dictate: sem mensagem para pi");
	assert.equal(env.ctx.ui.editorText, "explain the audio module");
});


test("onda do mic tolera tick sem frame e decai quando a captura para", async (t) => {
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

test("vad cliente: appends, depois commit, depois response.create na ordem", async () => {
	const env = setup([], vadGate([true, true, false, false, false]));
	await env.pi.command("stt-live").handler("unattended", env.ctx);
	await flush();
	for (let k = 0; k < 5; k++) env.micFrame(Buffer.alloc(960));
	const types = env.socket.sent.map((e) => e.type);
	const appendIdx = types.indexOf("input_audio_buffer.append");
	const commitIdx = types.indexOf("input_audio_buffer.commit");
	const createIdx = types.indexOf("response.create");
	assert.ok(appendIdx >= 0, "audio encaminhado");
	assert.ok(commitIdx > appendIdx, "commit depois dos appends");
	assert.ok(createIdx > commitIdx, "response.create depois do commit");
});

test("vad cliente: barge-in local para o player ao iniciar fala", async () => {
	const env = setup([], vadGate([true, true]));
	await startVoice(env);
	const before = env.playerStops;
	env.micFrame(Buffer.alloc(960));
	env.micFrame(Buffer.alloc(960)); // onset reached => speechStarted => player.stop()
	assert.equal(env.playerStops, before + 1, "player parado pelo gate local");
});

test("vad off (default): sem commit, appends seguem (regressao)", async () => {
	const env = setup(); // createScorer default => off => null => pass-through gate
	await startVoice(env);
	for (let k = 0; k < 10; k++) env.micFrame(Buffer.alloc(960));
	const types = env.socket.sent.map((e) => e.type);
	assert.ok(types.includes("input_audio_buffer.append"));
	assert.ok(!types.includes("input_audio_buffer.commit"), "off: nunca commit");
});

test("vad: loader de scorer que lanca cai para fallback e mantem o audio a fluir", async () => {
	let warned = "";
	const env = setup([], {
		createScorer: async (_e: any, _m: any, onWarn: (m: string) => void) => {
			onWarn("WASM indisponivel");
			return scriptedScorer([true, true, true]);
		},
		createGate: (options: any) => new SpeechGate({ ...options, onsetMs: 20, hangoverMs: 40, prefillMs: 0 }),
	});
	await startVoice(env);
	for (let k = 0; k < 3; k++) env.micFrame(Buffer.alloc(960));
	assert.ok(env.socket.sent.some((e) => e.type === "input_audio_buffer.append"), "audio continua");
});
