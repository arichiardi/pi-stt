/** Mode table (data) sanity: ids, defaults, transcript targets, instructions. */
import assert from "node:assert/strict";
import { test } from "node:test";

const {
	DEFAULT_VOICE_MODE,
	VOICE_MODES,
	VOICE_MODE_IDS,
	buildModeInstructions,
	defaultBasePrompt,
	modeRespondsAudio,
	sessionUpdateFor,
	debugSessionUpdate,
} = await import("../src/modes.ts");

test("mode ids match the table and the default is dictate", () => {
	assert.deepEqual([...VOICE_MODE_IDS], ["dictate", "unattended", "debug"]);
	assert.equal(DEFAULT_VOICE_MODE, "dictate");
	for (const id of VOICE_MODE_IDS) assert.equal(VOICE_MODES[id].id, id);
});

test("transcript targets per mode", () => {
	const t = (id: string) => VOICE_MODES[id as keyof typeof VOICE_MODES];
	assert.equal(t("dictate").userTranscript, "editor");
	assert.equal(t("dictate").agentTranscript, "none");
	assert.equal(t("unattended").userTranscript, "session");
	assert.equal(t("unattended").agentTranscript, "session");
	assert.equal(t("debug").userTranscript, "entry");
	assert.equal(t("debug").agentTranscript, "none");
});

test("debug behavior: transcription by default, text chat when responds", () => {
	const d = VOICE_MODES.debug;
	assert.deepEqual(d.debug, { responds: false });
	assert.equal(modeRespondsAudio(d), false, "debug never speaks");
	assert.equal(d.clientCommitResponse, false, "default debug is transcription: no response on commit");
	const chatting = { ...d, debug: { responds: true } };
	assert.equal(modeRespondsAudio(chatting), false);
});

test("session shape per mode", () => {
	const s = (id: string) => VOICE_MODES[id as keyof typeof VOICE_MODES];
	// dictate: silent listener
	assert.deepEqual(s("dictate").sessionUpdate, { outputModalities: ["text"], withTools: false, createResponse: false });
	assert.equal(s("dictate").clientCommitResponse, false);
	assert.equal(s("dictate").delegation, "off");
	assert.equal(s("dictate").announcePrompts, false);
	// unattended: full conversation
	assert.deepEqual(s("unattended").sessionUpdate, {});
	assert.equal(s("unattended").clientCommitResponse, true);
	assert.equal(s("unattended").startupContext, true);
	assert.equal(s("unattended").delegation, "on");
	assert.equal(s("unattended").announcePrompts, true);
	assert.equal(s("unattended").experimental, true);
	// debug default: ASR (transcription) session, no tools
	assert.equal(s("debug").sessionUpdate.withTools, false);
	assert.equal(s("debug").startupContext, false);
	assert.equal(s("debug").delegation, "off");
	assert.deepEqual(debugSessionUpdate(s("debug")), {
		sessionType: "transcription",
		withTools: false,
		createResponse: false,
	});
	assert.deepEqual(sessionUpdateFor(s("debug")), {
		sessionType: "transcription",
		withTools: false,
		createResponse: false,
	});
	// debug with responds: text-only conversation, no tools
	const respondingDebug = { ...s("debug"), debug: { responds: true } };
	assert.deepEqual(sessionUpdateFor(respondingDebug), {
		outputModalities: ["text"],
		withTools: false,
		createResponse: false,
	});
	// non-debug modes use their static entry
	assert.equal(sessionUpdateFor(s("dictate")), s("dictate").sessionUpdate);
	assert.equal(sessionUpdateFor(s("unattended")), s("unattended").sessionUpdate);
});

test("responds-audio follows the output modalities", () => {
	assert.equal(modeRespondsAudio(VOICE_MODES.unattended), true);
	assert.equal(modeRespondsAudio(VOICE_MODES.debug), false);
	assert.equal(modeRespondsAudio(VOICE_MODES.dictate), false);
});

test("instructions per mode", () => {
	const base = defaultBasePrompt("kapitan");
	assert.match(base, /kapitan/);
	assert.match(buildModeInstructions(VOICE_MODES.dictate, base, "ctx"), /Dictation mode/);
	assert.doesNotMatch(buildModeInstructions(VOICE_MODES.debug, base, "ctx"), /Working directory/);
	const dbg = buildModeInstructions(VOICE_MODES.debug, base, "ctx");
	assert.match(dbg, /Debug mode/);
	assert.match(dbg, /transcribes your speech/);
	const respondingDebug = { ...VOICE_MODES.debug, debug: { responds: true } };
	assert.match(buildModeInstructions(respondingDebug, base, "ctx"), /in text only/);
	const un = buildModeInstructions(VOICE_MODES.unattended, base, "Working directory: /x");
	assert.match(un, /kapitan/);
	assert.match(un, /Working directory: \/x/);
});

test("per-mode prompt override replaces the built-in instructions", () => {
	const base = defaultBasePrompt("kapitan");
	// Override wins over the built-in dictation instructions.
	const dictated = buildModeInstructions(VOICE_MODES.dictate, base, "ctx", "Keep answers under 10 words.");
	assert.equal(dictated, "Keep answers under 10 words.");
	assert.doesNotMatch(dictated, /Dictation mode/);
	// Override wins over the provider persona for unattended; startup context still appended.
	const un = buildModeInstructions(
		VOICE_MODES.unattended,
		base,
		"Working directory: /x",
		"Speak like a pirate.",
	);
	assert.equal(un, "Speak like a pirate.\n\nWorking directory: /x");
	// Override wins for debug too; no base persona or debug boilerplate remains.
	const dbg = buildModeInstructions(VOICE_MODES.debug, base, "ctx", "Custom debug prompt.");
	assert.equal(dbg, "Custom debug prompt.");
	// Blank overrides are ignored: defaults apply.
	assert.match(buildModeInstructions(VOICE_MODES.dictate, base, "ctx", "   "), /Dictation mode/);
});
