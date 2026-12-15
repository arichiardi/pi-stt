/** Mode table (data) sanity: ids, defaults, transcript targets, instructions. */
import assert from "node:assert/strict";
import { test } from "node:test";

const { DICTATION_INSTRUCTIONS, promptLanguage } = await import("../src/prompts.ts");

const {
	DEFAULT_VOICE_MODE,
	VOICE_MODES,
	VOICE_MODE_IDS,
	buildModeInstructions,
	defaultBasePrompt,
	modeRespondsAudio,
	sessionUpdateFor,
	debugSessionUpdate,
	dictationInstructions,
	modeDefaultPrompt,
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

test("modeDefaultPrompt picks the per-mode built-in default", () => {
	// dictate and debug share the backend persona + start policy.
	assert.equal(modeDefaultPrompt(VOICE_MODES.dictate), defaultBasePrompt());
	assert.equal(modeDefaultPrompt(VOICE_MODES.debug), defaultBasePrompt());
	// unattended ships its own prompt: no start.md, its own identity heading.
	const un = modeDefaultPrompt(VOICE_MODES.unattended);
	assert.match(un, /## Role & Identity/);
	assert.doesNotMatch(un, /Realtime conversation started\./);
	assert.doesNotMatch(un, /## Identity, tone, and role/);
});

test("unattended default substitutes nickname and language", () => {
	const un = modeDefaultPrompt(VOICE_MODES.unattended, "kapitan", "it");
	assert.match(un, /kapitan's voice assistant/);
	assert.match(un, /Always respond in Italian\.\*\* The user speaks Italian/);
	// No code leaves the token visible, per the README warning (no fallback).
	const bare = modeDefaultPrompt(VOICE_MODES.unattended);
	assert.match(bare, /\{\{ language \}\}/);
	// An unknown code does the same: never a blank or an invented language.
	const bad = modeDefaultPrompt(VOICE_MODES.unattended, "kapitan", "zz");
	assert.match(bad, /\{\{ language \}\}/);
	assert.doesNotMatch(bad, /Always respond in \./);
});

test("unattended instructions from the default keep the startup context", () => {
	const got = buildModeInstructions(
		VOICE_MODES.unattended,
		modeDefaultPrompt(VOICE_MODES.unattended, "kapitan", "it"),
		"Working directory: /x",
	);
	assert.match(got, /Italian/);
	assert.match(got, /Working directory: \/x/);
});

test("dictate default names the configured language", () => {
	const base = defaultBasePrompt("kapitan");
	const plain = buildModeInstructions(VOICE_MODES.dictate, base, "ctx");
	assert.match(plain, /Dictation mode/);
	assert.ok(!/Transcribe only in/.test(plain), "no language clause without a code");

	// The last argument is the raw config code, not an English name.
	const italian = buildModeInstructions(VOICE_MODES.dictate, base, "ctx", undefined, {}, "it");
	assert.match(italian, /Transcribe only in Italian/);
	// The rest of the built-in instructions survive the clause.
	assert.match(italian, /Dictation mode/);

	// An unknown code degrades to the plain default: no literal token, no invented name.
	const unknown = buildModeInstructions(VOICE_MODES.dictate, base, "ctx", undefined, {}, "zz");
	assert.equal(unknown, plain);
	assert.ok(!/\{\{/.test(unknown), "no unsubstituted token reaches the model");
});

test("dictationInstructions appends the clause only for a known code", () => {
	assert.equal(dictationInstructions(), DICTATION_INSTRUCTIONS);
	assert.ok(!/Transcribe only in/.test(dictationInstructions()));
	assert.match(dictationInstructions("de"), /Transcribe only in German; never translate/);
	// Case-insensitive, matching the /stt-settings command.
	assert.match(dictationInstructions(" PT "), /Transcribe only in Portuguese/);
	assert.equal(dictationInstructions("eng"), DICTATION_INSTRUCTIONS);
});

test("{{ language }} is substituted in a per-mode override", () => {
	const base = defaultBasePrompt("kapitan");
	// The token comes from the variable map built by promptLanguage().
	const got = buildModeInstructions(
		VOICE_MODES.dictate,
		base,
		"ctx",
		"Transcribe the user's speech in {{ language }}.",
		promptLanguage("it"),
	);
	assert.equal(got, "Transcribe the user's speech in Italian.");
	// An unknown code leaves the token visible rather than blanking it.
	const kept = buildModeInstructions(
		VOICE_MODES.dictate,
		base,
		"ctx",
		"Speech in {{ language }}.",
		promptLanguage("zz"),
	);
	assert.equal(kept, "Speech in {{ language }}.");
});

test("defaultBasePrompt keeps an unknown-language token visible", () => {
	// The persona has no {{ language }} token today; START_INSTRUCTIONS does via
	// the caller. Substitution must not blank or duplicate text when absent.
	assert.equal(defaultBasePrompt("kapitan"), defaultBasePrompt("kapitan", "zz"));
	assert.match(defaultBasePrompt("kapitan", "en"), /kapitan/);
});
