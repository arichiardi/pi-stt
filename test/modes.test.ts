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
	// debug: chat, no tools, no pi context
	assert.equal(s("debug").sessionUpdate.withTools, false);
	assert.equal(s("debug").startupContext, false);
	assert.equal(s("debug").delegation, "off");
});

test("responds-audio follows the output modalities", () => {
	assert.equal(modeRespondsAudio(VOICE_MODES.unattended), true);
	assert.equal(modeRespondsAudio(VOICE_MODES.debug), true);
	assert.equal(modeRespondsAudio(VOICE_MODES.dictate), false);
});

test("instructions per mode", () => {
	const base = defaultBasePrompt("kapitan");
	assert.match(base, /kapitan/);
	assert.match(buildModeInstructions(VOICE_MODES.dictate, base, "ctx"), /Dictation mode/);
	assert.doesNotMatch(buildModeInstructions(VOICE_MODES.debug, base, "ctx"), /Working directory/);
	assert.match(buildModeInstructions(VOICE_MODES.debug, base, "ctx"), /Debug mode/);
	const un = buildModeInstructions(VOICE_MODES.unattended, base, "Working directory: /x");
	assert.match(un, /kapitan/);
	assert.match(un, /Working directory: \/x/);
});
