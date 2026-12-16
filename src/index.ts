/**
 * /stt-live - voice conversation mode, mirroring the Codex CLI /voice.
 *
 * Flow:
 *   /stt-live  → opens a full-duplex realtime session (mic open, server VAD).
 *   You speak → the voice model replies and, for any work, calls
 *   `background_agent` (ADR 0002). The request becomes a normal pi turn:
 *   `<realtime_delegation><input>…</input></realtime_delegation>`.
 *   Progress and result return as `[BACKEND] …`, then
 *   `function_call_output` and a spoken reply.
 *
 * Modes (the first argument of /stt-live selects one):
 *   start      (default) - dictation: your words land in the editor; ENTER sends.
 *   unattended (experimental) - your words appear in the session and reach the
 *   agent automatically, no ENTER; the voice model can delegate work.
 *   debug      - test the voice link: your transcript prints in the console,
 *   nothing reaches the pi session (upstream /v1/realtime only).
 *   stop       - end the session; a bare `/stt-live` toggles it off when active.
 * Other commands: /stt-live [stop|mute|unmute|status]
 *                 /stt-provider - switch the active profile.
 * Shortcut: f9 - mute/unmute the microphone.
 *
 * This file is the glue: session lifecycle, audio wiring, and pi command /
 * event registration. The behavior lives in data-driven modules:
 *   modes.ts        session modes (dictate / unattended / debug) as a table
 *   ui/             phase table, widget, footer status, pi renderers, wave
 *   audio/          VAD pipeline (pre-VAD stage chain + gate) and the gate
 *   voice/          transcript routing, delegation controller, view reducer,
 *                   /stt-live command metadata
 *
 * Supports multiple providers: openai, llama.cpp, and any models.json entry
 * that exposes /v1/realtime.
 */

import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { SelectList } from "@earendil-works/pi-tui";
import type { ChildProcess } from "node:child_process";
import { BYTES_PER_SAMPLE, Player, Recorder, rmsLevel } from "./audio.ts";
import type { GateEvent, GatePhase } from "./audio/vad.ts";
import { createVadPipeline, defaultScorerDeps, type ScorerDeps, type VadPipeline } from "./audio/pipeline.ts";
import { log } from "./log.ts";
import { ensurePreview, playPreviewFile } from "./previews.ts";
import { openEchoAudio, EchoCleanup, type EchoAudio } from "./echo.ts";
import {
	VOICES,
	VAD_ENGINES,
	VAD_MODES,
	loadConfig,
	saveConfig,
	activeProvider,
	activeProviderName,
	resolveProvider,
	resolvePromptSource,
	normalizeVadEngine,
	SAMPLE_RATE,
	type SttConfig,
	type SttEntry,
	type VadMode,
} from "./config.ts";
import {
	HANDOFF_COMPLETE_ACK,
	finalAnswerText,
} from "./delegation.ts";
import { END_INSTRUCTIONS, promptLanguage } from "./prompts.ts";
import { buildStartupContext } from "./startup-context.ts";
import { createVoiceWidget } from "./ui/widget.ts";
import { statusText } from "./ui/status.ts";
import { TRANSCRIPT_ENTRY, VOICE_SPEECH_MESSAGE, registerVoiceRenderers } from "./ui/render.ts";
import type { VoiceViewState } from "./ui/phases.ts";
import { routeTranscript, type SpeechRole } from "./voice/transcript.ts";
import { capsLabel, isRealtimeUnsupportedError, parseProviderCaps, realtimeUnsupportedMessage, resolveModeSpec, resolveSessionAdaptation, startNote, type ProviderCaps } from "./voice/provider.ts";
import { DelegationController } from "./voice/delegation.ts";
import { nextView, type ViewEvent } from "./voice/state.ts";
import { STT_COMMAND, completeActions, commandDescription, usageHint } from "./voice/commands.ts";
import { resolveSttAction } from "./voice/actions.ts";
import {
	DEFAULT_VOICE_MODE,
	VOICE_MODES,
	buildModeInstructions,
	modeDefaultPrompt,
	sessionUpdateFor,
	type VoiceMode,
	type VoiceModeSpec,
} from "./modes.ts";
import { RealtimeSession, type RealtimeSessionOptions, type VoiceEvent } from "./realtime.ts";

const WIDGET_KEY = "voice";
const STATUS_KEY = "voice";
/** Session modes live in `modes.ts` (data); re-exported for convenience. */
export { DEFAULT_VOICE_MODE, VOICE_MODES, VOICE_MODE_IDS, type VoiceMode, type VoiceModeSpec } from "./modes.ts";

/** External dependencies (socket, AEC, microphone, player, VAD). Injectable for tests. */
export interface VoiceDeps extends ScorerDeps {
	openSocket?: RealtimeSessionOptions["openSocket"];
	openEcho: () => Promise<EchoAudio>;
	createPlayer: (...args: ConstructorParameters<typeof Player>) => Player;
	createRecorder: (...args: ConstructorParameters<typeof Recorder>) => Recorder;
}

const DEFAULT_DEPS: VoiceDeps = {
	openEcho: () => openEchoAudio(),
	createPlayer: (backend, onError) => new Player(backend, onError),
	createRecorder: (handlers) => new Recorder(handlers),
	...defaultScorerDeps,
};

export default function (pi: ExtensionAPI, overrides: Partial<VoiceDeps> = {}) {
	const deps: VoiceDeps = { ...DEFAULT_DEPS, ...overrides };
	let config: SttConfig = loadConfig();
	/** Provider name for the running session (key in the providers map). */
	let providerName = activeProviderName(config);
	/** Active entry (derived from config + providerName). */
	let settings: SttEntry = config.providers[providerName];
	/** Resolved provider info for the active session. */
	let resolvedBaseUrl = "";
	let resolvedSource = "";
	let session: RealtimeSession | undefined;
	let recorder: Recorder | undefined;
	let player: Player | undefined;
	/** VAD pipeline for the current session (pass-through when the engine is off). */
	let pipeline: VadPipeline | undefined;
	/** Label for `/stt-live status`: `<engine> · <wasm status>`. */
	let vadLabel = "server";
	let echoAudio: EchoAudio | undefined;
	const echoCleanup = new EchoCleanup();
	let muted = false;
	/** Active mode spec (dictate / unattended / debug). */
	let spec: VoiceModeSpec = VOICE_MODES[DEFAULT_VOICE_MODE];
	/** Provider caps detected from the session echo (ADR 0006). */
	let providerCaps: ProviderCaps | undefined;
	/** A pi run is in progress (agent_start → agent_end). */
	let agentRunning = false;
	let view: VoiceViewState = { phase: "listening", speaking: false };
	/** Average microphone level since the last waveform sample. */
	// Mean RMS of the 20 ms frames received since the last waveform tick (30 ms).
	let micSum = 0;
	let micCount = 0;
	let micLast = 0;
	let micLastAt = 0;
	/** Last VAD gate phase, to log transitions (silent/speaking). */
	let lastVadPhase: GatePhase = "silent";
	/** Per-session log flags: first frame + a 1 s mic heartbeat. */
	let firstFrameLogged = false;
	let lastHeartbeatAt = 0;
	/** Time (ms epoch) when the already queued audio finishes playing. */
	let playhead = 0;
	let speakingTimer: ReturnType<typeof setTimeout> | undefined;
	// The widget animates on its own (60 ms timer calling tui.requestRender);
	// here we only update state. The footer updates through setStatus().
	const refresh = () => {};

	/** Dispatch a view event; the reducer (voice/state.ts) computes the phase. */
	const dispatch = (event: ViewEvent) => {
		view = nextView(view, { muted, working: Boolean(delegation.active) }, event);
		refresh();
	};

	const active = () => Boolean(session);

	const takeMicLevel = () => {
		// With a 30 ms tick and 20 ms frames, some ticks bring no new frame: keep the last level instead of zeroing (avoids flicker).
		if (micCount) micLast = micSum / micCount;
		micSum = 0;
		micCount = 0;
		// Tolerate ticks without a frame, but do not freeze the waveform if capture stops.
		return Date.now() - micLastAt < 150 ? micLast : 0;
	};

	/** Advance the playhead by the duration of the audio queued for playback. */
	const scheduleOutput = (pcm: Buffer) => {
		const bytesPerMs = (SAMPLE_RATE * BYTES_PER_SAMPLE) / 1000;
		playhead = Math.max(Date.now(), playhead) + pcm.length / bytesPerMs;
	};

	/** End "speaking" only after the queued audio finished playing locally. */
	const endSpeakingWhenPlayed = (ctx: ExtensionContext) => {
		if (speakingTimer) clearTimeout(speakingTimer);
		speakingTimer = setTimeout(() => {
			speakingTimer = undefined;
			dispatch({ type: "spoken" });
			setStatus(ctx);
		}, Math.max(0, playhead - Date.now()) + 100);
	};

	const setStatus = (ctx: ExtensionContext) => {
		ctx.ui.setStatus(STATUS_KEY, statusText(view, ctx.ui.theme));
	};

	/** Delegation state machine: `background_agent` call -> pi turn. */
	const delegation = new DelegationController({
		reply: (callId, text, respond) => {
			session?.functionCallOutput(callId, text);
			if (respond) session?.createResponse();
		},
		sendTurn: (turn, steer) => {
			if (steer) pi.sendUserMessage(turn, { deliverAs: "steer" });
			else pi.sendUserMessage(turn);
		},
		isIdle: (ctx) => ctx.isIdle(),
		enterWorking: (ctx) => {
			dispatch({ type: "working" });
			setStatus(ctx);
		},
	});

	/**
	 * Consolidated speech. Routing is data-driven (voice/transcript.ts):
	 * `editor` (dictation, ENTER submits), `session` (visible message, model
	 * context, no turn), `entry` (mic line in the console), `none`.
	 */
	function recordTranscript(role: SpeechRole, text: string, ctx: ExtensionContext) {
		routeTranscript(role, text, spec, {
			appendEntry: (data) => pi.appendEntry(TRANSCRIPT_ENTRY, data),
			sendMessage: (content) =>
				pi.sendMessage(
					{ customType: VOICE_SPEECH_MESSAGE, content, display: true },
					agentRunning ? { deliverAs: "nextTurn" } : undefined,
				),
			sendTurn: (content) => {
				log(`turn len=${content.length} busy=${agentRunning}`);
				if (agentRunning) {
					// The agent is mid-turn: the phrase steers it.
					pi.sendMessage({ customType: VOICE_SPEECH_MESSAGE, content, display: true }, { deliverAs: "steer" });
				} else {
					// Idle: the phrase starts a turn (hands-free ENTER).
					pi.sendMessage({ customType: VOICE_SPEECH_MESSAGE, content, display: true }, { triggerTurn: true });
				}
			},
			setEditorText: (text) => {
				log(`editor setEditorText len=${text.length}`);
				ctx.ui.setEditorText(text);
			},
			getEditorText: () => ctx.ui.getEditorText?.(),
		});
	}

	function teardown(reason: string | undefined, ctx: ExtensionContext) {
		log(`teardown reason=${reason ?? "stop"}`);
		session?.close();
		session = undefined;
		spec = VOICE_MODES[DEFAULT_VOICE_MODE];
		providerCaps = undefined;
		recorder?.stop();
		recorder = undefined;
		player?.dispose();
		player = undefined;
		pipeline?.dispose();
		pipeline = undefined;
		vadLabel = "server";
		const oldEcho = echoAudio;
		echoAudio = undefined;
		if (oldEcho) echoCleanup.add(oldEcho);
		void echoCleanup.flush().catch(() => ctx.ui.notify("failed to release AEC module; cleanup will be retried", "warning"));
		delegation.clear();
		if (speakingTimer) clearTimeout(speakingTimer);
		speakingTimer = undefined;
		playhead = 0;
		micSum = 0;
		micCount = 0;
		micLast = 0;
		micLastAt = 0;
		dispatch({ type: "stop" });
		ctx.ui.setWidget(WIDGET_KEY, undefined);
		ctx.ui.setStatus(STATUS_KEY, undefined);
		if (reason) ctx.ui.notify(`voice session ended: ${reason}`, "warning");
	}

	function toggleMute(ctx: ExtensionContext) {
		if (!active()) return;
		muted = !muted;
		// Mute only affects capture: playback of the reply continues.
		recorder?.setMuted(muted);
		// Drop the pre-mute pre-roll so audio does not leak after unmute (R6).
		pipeline?.reset();
		micSum = 0;
		micCount = 0;
		micLast = 0;
		micLastAt = 0;
		dispatch(muted ? { type: "mute" } : { type: "unmute" });
		setStatus(ctx);
		ctx.ui.notify(muted ? "microphone muted (f9)" : "microphone active (f9)", "info");
	}

	async function start(ctx: ExtensionContext, opts: { mode?: VoiceMode } = {}) {
		if (active()) return; // the command resolves an active session to stop
		spec = VOICE_MODES[opts.mode ?? DEFAULT_VOICE_MODE];

		// Reload config to pick up any provider changes.
		config = loadConfig();
		providerName = activeProviderName(config);
		settings = config.providers[providerName];
		// Debug behavior is per-provider: `debugResponds` picks the text-only
		// conversation over the default transcription session. The client VAD
		// requests a response on commit only when the session answers, so the
		// transcription session stays silent even on a gateway that echoes a
		// conversation session.
		if (spec.id === "debug") {
			const responds = settings.debugResponds ?? false;
			spec = { ...spec, debug: { responds }, clientCommitResponse: responds };
		}

		const resolved = resolveProvider(providerName);
		if (!resolved.apiKey) {
			ctx.ui.notify(
				`no credential for provider "${providerName}" (source: ${resolved.source})`,
				"error",
			);
			return;
		}
		if (!resolved.baseUrl) {
			ctx.ui.notify(
				`provider "${providerName}" has no baseUrl: add it in models.json`,
				"error",
			);
			return;
		}

		resolvedBaseUrl = resolved.baseUrl;
		resolvedSource = resolved.source;
		muted = settings.muteOnStart;
		dispatch({ type: "start" });
		micSum = 0;
		micCount = 0;
		micLast = 0;
		micLastAt = 0;
		playhead = 0;
		pipeline = undefined;
		vadLabel = "server";
		lastVadPhase = "silent";
		firstFrameLogged = false;
		lastHeartbeatAt = Date.now();
		log(
			`start mode=${spec.id} provider=${providerName} model=${settings.model} voice=${settings.voice} language=${settings.language ?? "(none)"} vad=${settings.vad.engine} muted=${muted}`,
		);

		if (ctx.mode === "tui") {
			ctx.ui.setWidget(WIDGET_KEY, createVoiceWidget(() => ({ ...view, takeMicLevel })), {
				placement: "aboveEditor",
			});
		}

		const onEvent = (event: VoiceEvent) => handleEvent(event, ctx);

		// Show "connecting" until the session is configured; open the mic only after.
		setStatus(ctx);

		// Session shape comes from the mode spec: instructions, modality, tools.
		// A provider `prompt` replaces the built-in persona; the startup context is
		// appended only when the spec asks for it (unattended continues the session).
		const userName = config.userNickname || "user";
		// `{{ language }}` renders the English name of the configured code ("en" ->
		// "English"); an unknown or absent code leaves the token untouched.
		const promptVars = { user_nickname: userName, ...promptLanguage(settings.language) };
		const basePrompt = settings.prompt?.trim() || modeDefaultPrompt(spec, userName, settings.language);
		const startupContext = spec.startupContext
			? buildStartupContext(ctx.sessionManager.getBranch(), ctx.cwd)
			: "";
		// A per-mode override may be inline text or a `{ file }` reference (ADR 0009);
		// resolve it here, leaving the config's raw form untouched.
		const modePrompt = resolvePromptSource(settings.prompts?.[spec.id], promptVars);
		if (modePrompt.warning) log(`prompt: ${modePrompt.warning}`);
		const instructions = buildModeInstructions(
			spec,
			basePrompt,
			startupContext,
			modePrompt.text,
			promptVars,
			settings.language,
		);
		// The client VAD must not request a spoken response on commit when the spec
		// does not answer (dictate).
		const sessionSettings = spec.clientCommitResponse
			? settings
			: { ...settings, vad: { ...settings.vad, commitResponse: false } };
		const current = new RealtimeSession({
			apiKey: resolved.apiKey,
			baseUrl: resolved.baseUrl,
			settings: sessionSettings,
			instructions,
			updateOptions: sessionUpdateFor(spec),
			openSocket: deps.openSocket,
			onEvent,
			onClose: (reason) => {
				if (session === current) teardown(reason, ctx);
			},
		});
		session = current;

		try {
			await current.connect();
		} catch (error) {
			if (session === current) {
				teardown(undefined, ctx);
				// The gateway rejects a model with no realtime path at connect
				// time. Say that pi-stt cannot drive it yet, not just the raw error.
				const err = error as Error;
				const message = isRealtimeUnsupportedError(err)
					? realtimeUnsupportedMessage(settings.model)
					: err.message;
				log(`connect failed: ${err.message}`);
				ctx.ui.notify(`failed to open realtime session: ${message}`, "error");
			}
			return;
		}
		// /stt-live stop (or a failure) during connect already ended this session.
		if (session !== current) return;
		log(`connected transport=${current.transport?.impl ?? "?"} (${current.transport?.authMode ?? "?"})`);

		// Provider caps from the session echo (ADR 0006): an ASR-only model
		// cannot respond, so the resolved spec never requests a response and
		// routes the unattended transcript as an agent turn.
		const caps = parseProviderCaps(current.sessionInfo);
		providerCaps = caps;
		spec = resolveModeSpec(spec, caps);
		current.setCommitResponse(spec.clientCommitResponse);
		// A conversation session the gateway cannot transcribe (it dropped the
		// input-transcription field from its echo). The server only ASRs
		// committed audio in a transcription session, so the field is absent
		// from every conversation echo: dictate re-requests a transcription
		// session (the model may still ASR fine there, e.g. LFM3 with a
		// "Perform ASR" prompt); unattended splits on `speaks` - a non-speaking
		// model (higgs) is re-requested as a transcription session by the
		// adaptation below, a speaking model (LFM3) hears the audio directly
		// and mediates (ADR 0011).
		if (caps.inputTranscript === false && (spec.id === "dictate" || spec.id === "unattended")) {
			if (spec.id === "dictate") {
				current.updateSession({ sessionType: "transcription", withTools: false, createResponse: false });
				log("dictate: echo has no input transcription; re-requested a transcription session");
				ctx.ui.notify(
					`dictate: ${caps.model || "this model"} is not a speech-to-text (ASR) model. pi-stt adapts it for this session, so your words are still transcribed.`,
					"info",
				);
			} else if (caps.speaks) {
				log("unattended: echo has no input transcription; the model mediates, the words do not route as a turn");
				ctx.ui.notify(
					`unattended: ${caps.model || "this model"} hears your words and answers by voice; they do not reach the agent as text.`,
					"warning",
				);
			}
		}
		// Post-connect adaptation (ADR 0010): the echo revealed a capability
		// mismatch the mode assumed. The decision is data (provider.ts); only
		// the side effects stay here.
		const adaptation = resolveSessionAdaptation(spec, caps);
		if (adaptation) {
			if (adaptation.request) current.updateSession(adaptation.request);
			log(adaptation.log);
			if (adaptation.note) ctx.ui.notify(adaptation.note.message, adaptation.note.level);
		}
		log(`caps kind=${caps.kind} speaks=${caps.speaks} tools=${caps.tools} inputTranscript=${caps.inputTranscript ?? "?"} model=${caps.model || "(none)"}`);
		log(`session echo=${JSON.stringify(current.sessionInfo)}`);

		try {
			const routes = await deps.openEcho();
			if (session !== current) {
				echoCleanup.add(routes);
				await echoCleanup.flush().catch(() => ctx.ui.notify("failed to release AEC from cancelled session", "warning"));
				return;
			}
			echoAudio = routes;
			player = deps.createPlayer(routes.playback, (error) => {
				if (session === current) teardown(`player: ${error.message}`, ctx);
			});
			// VAD pipeline: pre-VAD stages (none for now), then the speech gate.
			// Engine "server" is a pass-through (no scorer, no events).
			pipeline = await createVadPipeline(settings.vad, [], deps, (message) => {
				if (session === current) ctx.ui.notify(message, "warning");
			});
			if (session !== current) return;
			vadLabel = pipeline.label;
			recorder = deps.createRecorder({
				onFrame: (frame) => {
					if (session !== current || !pipeline) return;
					const { frames, events } = pipeline.push(frame);
					for (const f of frames) current.appendAudio(f);
					for (const e of events) onGateEvent(e, current, ctx);
					const level = rmsLevel(frame);
					if (!firstFrameLogged) {
						firstFrameLogged = true;
						log(`first mic frame level=${level.toFixed(4)}`);
					}
					if (Date.now() - lastHeartbeatAt >= 1000) {
						lastHeartbeatAt = Date.now();
						log(
							`mic heartbeat level=${level.toFixed(6)} floor=${pipeline.noiseFloor.toFixed(6)} gate=${pipeline.gateLevel.toFixed(6)} phase=${pipeline.phase} frames=${frames.length}`,
						);
					}
					if (pipeline.phase !== lastVadPhase) {
						log(`vad ${lastVadPhase}->${pipeline.phase} level=${level.toFixed(4)}`);
						lastVadPhase = pipeline.phase;
					}
					// The meter sees every frame, so the waveform animates during silence.
					micSum += level;
					micCount++;
					micLastAt = Date.now();
				},
				onError: (error) => {
					ctx.ui.notify(`microphone: ${error.message}`, "error");
					if (session === current) teardown("microphone failure", ctx);
				},
			});
			recorder.setMuted(muted);
			recorder.start(routes.capture);
			log(`recorder started vad=${vadLabel}`);
		} catch (error) {
			if (session !== current) return;
			teardown(`failed to start audio: ${(error as Error).message}`, ctx);
			return;
		}

		dispatch({ type: "ready" });
		setStatus(ctx);
		ctx.ui.notify(startNote(spec, caps), "info");
	}

	function speak() {
		// Model audio arrives through `response.output_audio.delta`; here we only mark the state.
		dispatch({ type: "speak" });
	}

	/**
	 * Client-side VAD gate events. With `turn_detection: null` the server does not
	 * send `speech_started`; the gate does local barge-in and commits at the end.
	 */
	function onGateEvent(event: GateEvent, current: RealtimeSession, ctx: ExtensionContext) {
		log(`gate event=${event.type}`);
		if (event.type === "speechStarted") {
			if (speakingTimer) clearTimeout(speakingTimer);
			speakingTimer = undefined;
			playhead = 0;
			if (!muted) player?.stop();
			dispatch({ type: "interrupt" });
		} else {
			log("gate commit -> commitAndRespond");
			current.commitAndRespond();
		}
		setStatus(ctx);
	}

	function handleEvent(event: VoiceEvent, ctx: ExtensionContext) {
		switch (event.kind) {
			case "ready":
				// Informational: `start()` only moves to "listening" after connect() resolves.
				break;

			case "audio":
				if (muted) break;
				player?.write(event.pcm);
				scheduleOutput(event.pcm);
				if (speakingTimer) {
					clearTimeout(speakingTimer);
					speakingTimer = undefined;
				}
				if (!view.speaking) speak();
				break;

			case "speech_started":
				// Barge-in: the server cancels the reply (interrupt_response); the session truncates the audio.
				if (speakingTimer) clearTimeout(speakingTimer);
				speakingTimer = undefined;
				playhead = 0;
				player?.stop();
				dispatch({ type: "interrupt" });
				break;

			case "speech_stopped":
				dispatch({ type: "speechStopped" });
				break;

			case "user_transcript":
				log(`transcript user="${event.text}"`);
				recordTranscript("user", event.text, ctx);
				break;

			case "assistant_transcript":
				if (event.final) {
					log(`transcript agent="${event.text}"`);
					recordTranscript("agent", event.text, ctx);
				}
				break;

			case "background_agent":
				handoff(event.callId, event.prompt, ctx);
				break;

			case "remain_silent":
				// No visible effect and no reply (noop request).
				session?.functionCallOutput(event.callId, "");
				break;

			case "response_done":
				// Generation ended, but audio may still be playing: keep the waveform running to the end.
				endSpeakingWhenPlayed(ctx);
				break;

			case "error": {
				log(`error="${event.message}" dialect=${event.dialectHint ? "yes" : "no"}`);
				const hint = event.dialectHint ? " — payload rejected by the API; check session format" : "";
				ctx.ui.notify(`voice: ${event.message}${hint}`, "error");
				break;
			}
		}
		setStatus(ctx);
	}

	/**
	 * `background_agent` (handoff output, V2): the DelegationController
	 * (voice/delegation.ts) routes it per mode spec.
	 */
	function handoff(callId: string, prompt: string, ctx: ExtensionContext) {
		delegation.handle(spec, callId, prompt, ctx);
	}

	// ------------------------------------------------------------------ commands

	pi.registerCommand(STT_COMMAND, {
		description: commandDescription(),
		getArgumentCompletions: completeActions,
		handler: async (args, ctx) => {
			const action = (args || "").trim().toLowerCase();
			// Start/stop comes from the pure resolver (voice/commands.ts): an active
			// session turns a bare call or a mode argument into the toggle-stop.
			const lifecycle = resolveSttAction(args, active());
			if (lifecycle.kind === "start") {
				await start(ctx, { mode: lifecycle.mode });
				return;
			}
			// Stop: explicit `stop`, or any argument while a session is active
			// (the resolver turns that into the toggle-stop).
			if (lifecycle.kind === "stop") {
				if (!active()) {
					await echoCleanup.flush().catch(() => ctx.ui.notify("failed to release AEC module", "warning"));
					ctx.ui.notify("no active voice session", "info");
					return;
				}
				teardown(undefined, ctx);
				ctx.ui.notify("voice session stopped", "info");
				return;
			}
			switch (action) {
				case "mute":
				case "unmute":
					if (!active()) {
						ctx.ui.notify("voice is not active", "info");
						return;
					}
					if ((action === "mute") !== muted) toggleMute(ctx);
					return;
				case "status": {
				const resolved = resolveProvider(providerName);
					const current = activeProvider(config);
					ctx.ui.notify(
						[
							`status: ${active() ? view.phase : "inactive"}`,
							`provider: ${providerName}`,
							`voice: ${current.voice}`,
							`model: ${current.model}`,
							`credential: ${resolved.apiKey ? `ok (${resolved.source})` : "missing"}`,
							`base url: ${resolved.baseUrl || "(none)"}`,
							`transport: ${session?.transport?.impl ?? "-"} · auth: ${session?.transport?.authMode ?? "-"} · protocol: realtime V2`,
							`vad: ${vadLabel}${pipeline ? ` · gate: ${pipeline.phase}` : ""}`,
							`mode: ${spec.label}`,
					`caps: ${providerCaps ? capsLabel(providerCaps) : "-"}`,
							`output: ${player ? "open" : "closed"} · input: ${recorder ? "open" : "closed"}`,
						].join("\n"),
						"info",
					);
					return;
				}
				default:
					ctx.ui.notify(usageHint(action), "warning");
			}
		},
	});

	/** Merge a patch into the active provider entry and persist. */
	function updateProvider(patch: Partial<SttEntry>): void {
		const merged: SttEntry = { ...settings, ...patch };
		settings = merged;
		config = { ...config, providers: { ...config.providers, [providerName]: merged } };
		saveConfig(config);
	}

	/** Active settings as lines (used by /stt-settings with no args). */
	function settingsLines(): string[] {
		const v = settings.vad;
		return [
			`provider: ${providerName}`,
			`voice: ${settings.voice}`,
			`language: ${settings.language ?? "(auto)"}`,
			`model: ${settings.model}`,
			`prompt: ${settings.prompt?.trim() ? `custom (${settings.prompt.trim().length} chars)` : "(default persona)"}`,
			...(Object.keys(settings.prompts ?? {}).length > 0
				? [`prompts (per mode): ${Object.entries(settings.prompts).map(([mode, src]) => `${mode} (${typeof src === "string" ? `${src.trim().length} chars` : `file ${src.file}`})`).join(", ")}`]
				: []),
			`vad: ${v.engine} · mode: ${v.mode} · onset ${v.onsetMs}ms · hangover ${v.hangoverMs}ms · prefill ${v.prefillMs}ms`,
		];
	}

	// ------------------------------------------------------------------ settings

	pi.registerCommand("stt-settings", {
		description: "Voice settings: show | voice | language <code> | model <id> | vad [engine|mode <m>] | provider",
		getArgumentCompletions: (prefix) =>
			["voice", "language", "model", "vad", "provider"].filter((o) => o.startsWith(prefix)).map((o) => ({ value: o, label: o })),
		handler: async (args, ctx) => {
			const parts = (args || "").trim().split(/\s+/);
			const sub = (parts[0] || "").toLowerCase();
			const rest = parts.slice(1).join(" ").trim();

			switch (sub) {
				case "": {
					ctx.ui.notify(
						[...settingsLines(), "", "use: voice | language <code> | model <id> | vad <engine> | vad mode <mode> | provider"].join("\n"),
						"info",
					);
					return;
				}
				case "voice": {
					const choice = await pickVoice(ctx);
					if (!choice) return;
					updateProvider({ voice: choice });
					ctx.ui.notify(`voice set to ${choice} - applies to the next session`, "info");
					return;
				}
				case "language": {
					if (!rest) {
						ctx.ui.notify(
							`language: ${settings.language ?? "(auto)"}\nuse: /stt-settings language <code> (e.g. en, pt, es, zh)\ncode list: ar da de el en es fi fr he it ja ko nl pl pt sv tr zh`,
							"info",
						);
						return;
					}
					const code = rest.toLowerCase();
					updateProvider({ language: code });
					ctx.ui.notify(`language set to ${code} - applies to the next session`, "info");
					return;
				}
				case "model": {
					if (!rest) {
						ctx.ui.notify(`current model: ${settings.model}\nuse: /stt-settings model <id>`, "info");
						return;
					}
					updateProvider({ model: rest });
					ctx.ui.notify(`model set to ${rest} for provider "${providerName}" - applies to the next session`, "info");
					return;
				}
				case "vad": {
					const arg = (parts[1] || "").toLowerCase();
					if (!arg) {
						ctx.ui.notify(
							`vad: ${settings.vad.engine} · mode: ${settings.vad.mode}\nuse: /stt-settings vad <engine> | vad mode <mode>`,
							"info",
						);
						return;
					}
					if (arg === "mode") {
						const mode = (parts[2] || "").toLowerCase() as VadMode;
						if (!VAD_MODES.includes(mode)) {
							ctx.ui.notify(`vad mode must be: ${VAD_MODES.join(", ")}`, "warning");
							return;
						}
						updateProvider({ vad: { ...settings.vad, mode } });
						ctx.ui.notify(`vad mode set to ${mode} - applies to the next session`, "info");
						return;
					}
					const engine = normalizeVadEngine(arg);
					if (!engine) {
						ctx.ui.notify(`vad engine must be: ${VAD_ENGINES.join(", ")}`, "warning");
						return;
					}
					updateProvider({ vad: { ...settings.vad, engine } });
					ctx.ui.notify(
						`vad engine set to ${engine} - applies to the next session${
							active() ? " (stop the session to apply)" : ""
						}`,
						"info",
					);
					return;
				}
				case "provider": {
					await pickProvider(ctx);
					return;
				}
				default:
					ctx.ui.notify(`/stt-settings ${sub}: use voice, language, model, vad, provider, or run /stt-settings to show`, "warning");
			}
		},
	});

	/**
	 * Voice picker with preview: moving the cursor plays the voice sample
	 * (generated once and cached). Enter confirms, Esc cancels.
	 */
	function pickVoice(ctx: ExtensionCommandContext): Promise<string | undefined> {
		const voiceList = settings.voices ?? [...VOICES];
		return ctx.ui.custom<string | undefined>((_tui, theme, _kb, done) => {
			let current: ChildProcess | undefined;
			let seq = 0;
			let warned = false;

			const stopPlayback = () => {
				current?.kill();
				current = undefined;
			};

			const preview = async (voice: string) => {
				const mine = ++seq;
				stopPlayback();
				// Voice preview uses the OpenAI TTS endpoint; only valid for OpenAI-hosted providers.
				const resolved = resolveProvider(providerName);
				if (!resolved.apiKey || !resolved.baseUrl.includes("api.openai.com")) {
					if (!warned) ctx.ui.notify("preview unavailable: voice preview is OpenAI-only", "warning");
					warned = true;
					return;
				}
				try {
					const path = await ensurePreview(voice, resolved.apiKey);
					if (mine !== seq) return; // cursor already moved
					current = playPreviewFile(path);
				} catch (error) {
					if (!warned) ctx.ui.notify(String((error as Error).message ?? error), "warning");
					warned = true;
				}
			};

			const list = new SelectList(
				voiceList.map((v) => ({ value: v, label: v, description: v === settings.voice ? "current" : undefined })),
				voiceList.length,
				{
					selectedPrefix: (t) => theme.fg("accent", t),
					selectedText: (t) => theme.fg("accent", t),
					description: (t) => theme.fg("dim", t),
					scrollInfo: (t) => theme.fg("dim", t),
					noMatch: (t) => theme.fg("warning", t),
				},
			);
			const initial = Math.max(0, voiceList.indexOf(settings.voice));
			list.setSelectedIndex(initial);
			list.onSelectionChange = (item) => void preview(item.value as string);
			list.onSelect = (item) => {
				stopPlayback();
				done(item.value as string);
			};
			list.onCancel = () => {
				stopPlayback();
				done(undefined);
			};

			return {
				render: (width: number) => [
					theme.fg("accent", `Conversation voice (current: ${settings.voice}) — ↑↓ preview · enter select · esc cancel`),
					...list.render(width),
				],
				handleInput: (data: string) => list.handleInput(data),
				invalidate: () => list.invalidate?.(),
				dispose: () => {
					seq++;
					stopPlayback();
				},
			};
		});
	}

	pi.registerShortcut("f9", {
		description: "Voice: mute/unmute microphone",
		handler: async (ctx) => {
			if (!active()) {
				ctx.ui.notify("voice inactive — use /stt-live to start", "info");
				return;
			}
			toggleMute(ctx);
		},
	});

	/** Provider picker: choose the active provider (key in stt.json providers). */
	async function pickProvider(ctx: ExtensionCommandContext): Promise<void> {
		const names = Object.keys(config.providers);
		if (names.length === 0) {
			ctx.ui.notify("no providers configured in stt.json", "warning");
			return;
		}
		if (names.length === 1) {
			const p = config.providers[names[0]!];
			ctx.ui.notify(`only one provider: "${names[0]}" (model: ${p.model})`, "info");
			return;
		}
		const selected = await ctx.ui.custom<string | undefined>((_tui, theme, _kb, done) => {
			const list = new SelectList(
				names.map((name) => {
					const p = config.providers[name]!;
					const desc = `model: ${p.model} · vad: ${p.vad.engine}`;
					return { value: name, label: name, description: name === providerName ? "active (current)" : desc };
				}),
				Math.min(names.length, 8),
				{
					selectedPrefix: (t: string) => theme.fg("accent", t),
					selectedText: (t: string) => theme.fg("accent", t),
					description: (t: string) => theme.fg("dim", t),
					scrollInfo: (t: string) => theme.fg("dim", t),
					noMatch: (t: string) => theme.fg("warning", t),
				},
			);
			const idx = Math.max(0, names.indexOf(providerName));
			list.setSelectedIndex(idx);
			list.onSelect = (item) => done(item.value as string);
			list.onCancel = () => done(undefined);
			return {
				render: (width: number) => [
					theme.fg("accent", "Select provider — enter switch · esc cancel"),
					...list.render(width),
				],
				handleInput: (data: string) => list.handleInput(data),
					invalidate: () => list.invalidate?.(),
					dispose: () => {},
			};
		});
		if (!selected) return;
		if (active()) {
			ctx.ui.notify(
				`provider set to "${selected}" — stop the current session first (/stt-live stop)`,
				"warning",
			);
			return;
		}
		providerName = selected;
		settings = config.providers[selected]!;
		const resolved = resolveProvider(providerName);
		ctx.ui.notify(
			`active provider: "${providerName}" (model: ${settings.model}) — base: ${resolved.baseUrl || "(none)"}`,
			"info",
		);
	}

	// ------------------------------------------------------------------ events

	// Hide the delegation XML in the transcript, show the [USER]/[VOICE] lines
	// and the debug mic lines (ui/render.ts).
	registerVoiceRenderers(pi);

	pi.on("agent_start", () => {
		agentRunning = true;
	});

	pi.on("agent_end", async (event, ctx) => {
		agentRunning = false;
		const callId = delegation.active;
		if (!session || !callId) return;
		delegation.clear();
		// Result as a [BACKEND] item; then the call completion.
		const answer = finalAnswerText(event.messages);
		if (answer) session.backendItem(answer);
		session.functionCallOutput(callId, HANDOFF_COMPLETE_ACK);
		session.createResponse();
		dispatch({ type: "workingDone" });
		setStatus(ctx);
	});

	// A decision request (permission prompt, error, confirmation) is announced by voice.
	pi.on("ui_prompt_start", async (event, ctx) => {
		if (!session || !spec.announcePrompts) return;
		session.backendItem(`the agent needs a decision in the terminal: ${event.title ?? event.kind}`);
		session.createResponse();
		refresh();
		setStatus(ctx);
	});

	pi.on("session_shutdown", async (_event, ctx) => {
		if (session) {
			session.developerText(END_INSTRUCTIONS);
			teardown(undefined, ctx);
		}
		await echoCleanup.flush().catch(() => ctx.ui.notify("failed to release AEC module on shutdown", "warning"));
	});
}
