/**
 * Runtime repro: load the real extension through jiti (pi's loader), drive a
 * voice session with fake audio/socket, and print everything the pi console
 * would receive.
 */
import { createJiti } from "/home/kapitan/.asdf/installs/nodejs/24.21.0/lib/node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/jiti-loader.js";
import * as tui from "@earendil-works/pi-tui";

const jiti = createJiti(import.meta.url);
const ext = await jiti.import("/home/kapitan/git/pi-stt/src/index.ts", { default: true });

// ---------------------------------------------------------------- spy pi

const sent = [];
const entries = [];
const userMsgs = [];
const editors = [];
const notifies = [];
const renderers = { message: {}, entry: {} };
let markdownTx = null;
const commands = {};
const handlers = {};

const pi = {
	registerCommand: (name, def) => (commands[name] = def),
	registerShortcut: () => {},
	on: (event, fn) => (handlers[event] = fn),
	registerMessageRenderer: (t, r) => (renderers.message[t] = r),
	registerEntryRenderer: (t, r) => (renderers.entry[t] = r),
	registerMarkdownTransformer: (fn) => (markdownTx = fn),
	sendMessage: (msg, opts) => sent.push({ msg, opts }),
	appendEntry: (t, data) => entries.push({ t, data }),
	sendUserMessage: (content, opts) => userMsgs.push({ content, opts }),
};

const theme = { fg: (c, s) => s, bg: (c, t2) => t2, error: "error", muted: "muted" };
let editorText = "";
const ctx = {
	mode: "tui",
	cwd: "/home/kapitan/git/pi-stt",
	idle: true,
	isIdle: () => true,
	ui: {
		theme,
		notify: (text, level) => notifies.push(`[${level}] ${text}`),
		setStatus: () => {},
		setWidget: (key, widget) => { ctx.ui.widget = widget; },
		getEditorText: () => editorText,
		setEditorText: (t) => { editorText = t; editors.push(t); },
	},
	sessionManager: { getBranch: () => "main" },
};

// ---------------------------------------------------------------- fake audio

let socketHandlers;
const openSocket = async (options) => {
	socketHandlers = options.handlers;
	setImmediate(() => options.handlers.onOpen());
	return {
		send: () => {},
		close: () => setImmediate(() => socketHandlers.onClose("test close")),
		transport: { impl: "fake", authMode: "key" },
	};
};
const server = (event) => socketHandlers.onMessage(JSON.stringify(event));

let recorderHandlers;
const overrides = {
	openSocket,
	openEcho: async () => ({ capture: {}, playback: {}, close: async () => {} }),
	createRecorder: (h) => {
		recorderHandlers = h;
		return { start() {}, stop() {}, setMuted() {} };
	},
	createPlayer: () => ({ write() {}, stop() {}, dispose() {} }),
	createScorer: async (engine) => {
		// Deterministic scorer: silent, then 5 voiced frames, then silent.
		let n = 0;
		return {
			kind: "rms",
			score: () => {
				n++;
				return n > 5 && n <= 10;
			},
		};
	},
};

ext(pi, overrides);

const frame = Buffer.from(new Int16Array(480).map((_, i) => (i % 7) * 10));

async function run(mode) {
	notify.length = 0;
	sent.length = 0;
	entries.length = 0;
	editors.length = 0;
	const start = Date.now();
	await commands["stt-live"].handler(mode, ctx);
	while (Date.now() - start < 1500 && !ctx.ui.widget) await new Promise((r) => setTimeout(r, 20));
	console.log(`\n=== mode: ${mode} ===`);
	console.log("widget registered:", Boolean(ctx.ui.widget), "| notifies:", notifies.map((n) => n.replace("voice", "v")));
	// Feed frames through the VAD pipeline until the gate commits.
	for (let i = 0; i < 60; i++) {
		recorderHandlers.onFrame(frame);
		await new Promise((r) => setTimeout(r, 2));
	}
	// The server transcribes the committed utterance.
	server({ type: "conversation.item.input_audio_transcription.completed", transcript: "olá mundo, como está" });
	await new Promise((r) => setTimeout(r, 50));
	console.log("setEditorText calls:", JSON.stringify(editors));
	console.log("appendEntry calls:", JSON.stringify(entries));
	console.log("sendMessage calls:", sent.map((s) => `${s.msg.customType}: ${JSON.stringify(s.msg.content)}${s.opts ? " " + JSON.stringify(s.opts) : ""}`));
	// Render what the console would show.
	for (const s of sent) {
		const r = renderers.message[s.msg.customType];
		if (r) {
			try {
				const comp = r(s.msg, { outputPad: 0 }, theme);
				console.log("renderer output:", JSON.stringify(comp.render?.(80) ?? comp));
			} catch (e) {
				console.log("RENDERER THREW:", e.message);
			}
		}
	}
	for (const e of entries) {
		const r = renderers.entry[e.t];
		if (r) {
			try {
				const comp = r({ customType: e.t, data: e.data }, {}, theme);
				console.log("entry renderer output:", comp ? JSON.stringify(comp.render?.(80) ?? comp) : "(undefined - NOT SHOWN)");
			} catch (ex) {
				console.log("ENTRY RENDERER THREW:", ex.message);
			}
		} else {
			console.log("NO ENTRY RENDERER for", e.t, "- NOT SHOWN");
		}
	}
	await commands["stt-live"].handler("stop", ctx);
}

await run("dictate");
await run("unattended");
await run("debug");
console.log("\n=== done ===");
process.exit(0);
