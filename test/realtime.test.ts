/**
 * Offline tests for the realtime V2 protocol (ADR 0002): event parser,
 * `session.update` payload, and instructions.
 * Run: node --test --experimental-strip-types ~/.pi/agent/extensions/voice/tests/realtime.test.ts
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { DEFAULT_PROVIDER } from "../src/config.ts";
import { BACKGROUND_AGENT_TOOL, REMAIN_SILENT_TOOL, buildInstructions, buildSessionUpdate, developerItem, parseRealtimeEvent } from "../src/realtime.ts";
import { backendPrompt, START_INSTRUCTIONS, END_INSTRUCTIONS } from "../src/prompts.ts";

const here = dirname(fileURLToPath(import.meta.url));
const fixture = JSON.parse(readFileSync(join(here, "fixtures/realtime-events.json"), "utf8")) as Array<{
	name: string;
	raw: unknown;
	expect: Record<string, unknown>;
}>;

for (const testCase of fixture) {
	test(`realtime: ${testCase.name}`, () => {
		const event = parseRealtimeEvent(testCase.raw) as Record<string, unknown> | null;
		assert.ok(event, "event should be recognized");
		for (const [key, expected] of Object.entries(testCase.expect)) {
			if (key === "pcmBase64") {
				assert.equal((event.pcm as Buffer).toString("base64"), expected);
			} else if (key === "message") {
				assert.equal(event.message, expected);
			} else {
				assert.equal(event[key], expected, `field ${key}`);
			}
		}
	});
}

test("garbage does not become an event", () => {
	assert.equal(parseRealtimeEvent(null), null);
	assert.equal(parseRealtimeEvent("texto"), null);
	assert.equal(parseRealtimeEvent({ no: "type" }), null);
});

test("response.output_text delta/done map to the assistant transcript", () => {
	assert.deepEqual(parseRealtimeEvent({ type: "response.output_text.delta", delta: "lin" }), {
		kind: "assistant_transcript",
		text: "lin",
		final: false,
	});
	assert.deepEqual(parseRealtimeEvent({ type: "response.output_text.done", text: "link works" }), {
		kind: "assistant_transcript",
		text: "link works",
		final: true,
	});
});

test("V2 payload: conversation with auto-response and server VAD", () => {
	const session = buildSessionUpdate(DEFAULT_PROVIDER, "instr") as any;
	assert.equal(session.type, "session.update");
	assert.equal(session.session.type, "realtime");
	assert.deepEqual(session.session.output_modalities, ["audio"]);
	const turn = session.session.audio.input.turn_detection;
	assert.equal(turn.type, "server_vad");
	assert.equal(turn.create_response, true);
	assert.equal(turn.interrupt_response, true);
	assert.equal(turn.silence_duration_ms, 500);
	assert.equal(session.session.audio.input.noise_reduction.type, "near_field");
	assert.equal(session.session.audio.input.transcription.model, "gpt-4o-mini-transcribe");
	assert.equal(session.session.audio.output.voice, DEFAULT_PROVIDER.voice);
	assert.equal(session.session.tool_choice, "auto");
	assert.equal(session.session.instructions, "instr");
	assert.equal(session.session.model, undefined, "model goes in the URL");
});

test("V2 payload: transcription session is minimal and language-tagged", () => {
	const session = buildSessionUpdate({ ...DEFAULT_PROVIDER, language: "en" }, "ignored", { sessionType: "transcription" }) as any;
	assert.equal(session.session.type, "transcription");
	assert.deepEqual(session.session.audio.input.transcription, { language: "en" });
	assert.equal(session.session.audio.input.turn_detection, null);
	assert.equal(session.session.audio.output, undefined, "no output in an ASR session");
	assert.equal(session.session.tools, undefined);
	assert.equal(session.session.instructions, undefined);
	assert.equal(session.session.output_modalities, undefined);
});

test("V2 payload: background_agent and remain_silent keep the API names", () => {
	const tools = (buildSessionUpdate(DEFAULT_PROVIDER, "x") as any).session.tools as Array<any>;
	assert.deepEqual(
		tools.map((tool) => tool.name),
		[BACKGROUND_AGENT_TOOL, REMAIN_SILENT_TOOL],
	);
	assert.deepEqual(tools[0].parameters.required, ["prompt"]);
	assert.equal(tools[0].parameters.additionalProperties, false);
});

test("client vad active => turn_detection null; off => server_vad preserved", () => {
	const client = { ...DEFAULT_PROVIDER, vad: { ...DEFAULT_PROVIDER.vad, engine: "fvad" as const } };
	assert.equal((buildSessionUpdate(client, "x") as any).session.audio.input.turn_detection, null);
	const rms = { ...DEFAULT_PROVIDER, vad: { ...DEFAULT_PROVIDER.vad, engine: "rms" as const } };
	assert.equal((buildSessionUpdate(rms, "x") as any).session.audio.input.turn_detection, null);
	assert.equal((buildSessionUpdate(DEFAULT_PROVIDER, "x") as any).session.audio.input.turn_detection.type, "server_vad");
});

test("default model prioritizes cost-effectiveness", () => {
	assert.equal(DEFAULT_PROVIDER.model, "gpt-realtime-2.1-mini");
});

test("session update: language omitted by default, sent as output+transcription when set", () => {
	const noLang = buildSessionUpdate(DEFAULT_PROVIDER, "x") as any;
	assert.equal(noLang.session.audio.output.language, undefined);
	const withLang = buildSessionUpdate({ ...DEFAULT_PROVIDER, language: "en" }, "x") as any;
	assert.equal(withLang.session.audio.output.language, "en");
	assert.equal(withLang.session.audio.input.transcription.language, "en");
});

test("instructions: backend prompt, with startup context when present", () => {
	const prompt = backendPrompt("Igor");
	assert.ok(prompt.startsWith("## Identity, tone, and role"));
	assert.ok(prompt.includes("The user's name is Igor."));
	assert.ok(!prompt.includes("{{ user_first_name }}"));
	assert.equal(buildInstructions(prompt), prompt.trim());
	assert.equal(buildInstructions(prompt, "Context X"), `${prompt.trim()}\n\nContext X`);
});

test("start and end developer items come from templates", () => {
	assert.ok(START_INSTRUCTIONS.startsWith("Realtime conversation started."));
	assert.ok(END_INSTRUCTIONS.startsWith("Realtime conversation ended."));
	const item = developerItem("hi") as any;
	assert.equal(item.type, "conversation.item.create");
	assert.equal(item.item.role, "developer");
	assert.equal(item.item.content[0].type, "input_text");
});
