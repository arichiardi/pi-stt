/**
 * Config tests: ar-llm file path and VAD normalization.
 */

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { join } from "node:path";
import { agentDir, settingsPath, normalizeVad, normalizeVadEngine, loadConfig, resolvePromptSource, DEFAULT_VAD, DEFAULT_PROVIDER } from "../src/config.ts";
import { LANGUAGE_CODES, languageName, promptLanguage, renderPromptTemplate } from "../src/prompts.ts";

test("agentDir follows PI_CODING_AGENT_DIR", () => {
	const prev = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = "/tmp/pi-agent-test";
	try {
		assert.equal(agentDir(), "/tmp/pi-agent-test");
		assert.equal(settingsPath(), join("/tmp/pi-agent-test", "ar-llm", "stt.json"));
	} finally {
		if (prev === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = prev;
	}
});

test("default engine is off (OpenAI keeps server VAD)", () => {
	assert.equal(DEFAULT_VAD.engine, "server");
	assert.equal(DEFAULT_PROVIDER.vad.engine, "server");
});

test("normalizeVad merges on top of defaults", () => {
	const v = normalizeVad({ engine: "fvad", onsetMs: 40 });
	assert.equal(v.engine, "fvad");
	assert.equal(v.onsetMs, 40);
	assert.equal(v.hangoverMs, DEFAULT_VAD.hangoverMs);
	assert.equal(v.prefillMs, DEFAULT_VAD.prefillMs);
	assert.equal(v.commitResponse, DEFAULT_VAD.commitResponse);
});

test("normalizeVad clamps ranges and rejects invalid engine", () => {
	const v = normalizeVad({ engine: "nonsense" as never, onsetMs: 9999, hangoverMs: 0, prefillMs: -5 });
	assert.equal(v.engine, DEFAULT_VAD.engine, "invalid engine falls back to default");
	assert.equal(v.onsetMs, 200);
	assert.equal(v.hangoverMs, 200);
	assert.equal(v.prefillMs, 0);
});

test("normalizeVad with no input returns defaults", () => {
	assert.deepEqual(normalizeVad(), DEFAULT_VAD);
});

test("loadConfig keeps voice in list, falls back to first when absent", () => {
	const prev = process.env.PI_CODING_AGENT_DIR;
	const dir = mkdtempSync(`${tmpdir()}/pi-stt-voices-`);
	try {
		process.env.PI_CODING_AGENT_DIR = dir;
		mkdirSync(join(dir, "ar-llm"), { recursive: true });
		writeFileSync(join(dir, "ar-llm", "stt.json"), JSON.stringify({ providers: { p: { model: "m", voice: "nope", voices: ["female", "male"], language: "en", prompt: "  Be terse.  " } } }));
		const cfg = loadConfig();
		assert.deepEqual(cfg.providers.p!.voices, ["female", "male"]);
		assert.equal(cfg.providers.p!.voice, "female");
		assert.equal(cfg.providers.p!.language, "en");
		assert.equal(cfg.providers.p!.prompt, "  Be terse.  ");
	} finally {
		if (prev === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = prev;
		rmSync(dir, { recursive: true, force: true });
	}
});

test("loadConfig keeps per-mode prompts, drops blank and unknown keys", () => {
	const prev = process.env.PI_STT_AGENT_DIR;
	const dir = mkdtempSync(`${tmpdir()}/pi-stt-prompts-`);
	try {
		process.env.PI_STT_AGENT_DIR = dir;
		mkdirSync(join(dir, "ar-llm"), { recursive: true });
		writeFileSync(join(dir, "ar-llm", "stt.json"), JSON.stringify({
			providers: { p: {
				model: "m",
				voice: "v",
				prompts: {
					unattended: "Speak like a pirate.",
					dictate: "   ",
					nope: "unknown mode",
				},
			} } },
		));
		const cfg = loadConfig();
		assert.deepEqual(cfg.providers.p!.prompts, { unattended: "Speak like a pirate." });
	} finally {
		if (prev === undefined) delete process.env.PI_STT_AGENT_DIR;
		else process.env.PI_STT_AGENT_DIR = prev;
		rmSync(dir, { recursive: true, force: true });
	}
});

test("loadConfig drops prompts when absent or empty", () => {
	const prev = process.env.PI_STT_AGENT_DIR;
	const dir = mkdtempSync(`${tmpdir()}/pi-stt-noprompts-`);
	try {
		process.env.PI_STT_AGENT_DIR = dir;
		mkdirSync(join(dir, "ar-llm"), { recursive: true });
		writeFileSync(join(dir, "ar-llm", "stt.json"), JSON.stringify({ providers: { p: { model: "m", voice: "v", prompts: {} }, q: { model: "m", voice: "v" } } }));
		const cfg = loadConfig();
		assert.equal(cfg.providers.p!.prompts, undefined);
		assert.equal(cfg.providers.q!.prompts, undefined);
	} finally {
		if (prev === undefined) delete process.env.PI_STT_AGENT_DIR;
		else process.env.PI_STT_AGENT_DIR = prev;
		rmSync(dir, { recursive: true, force: true });
	}
});

test("loadConfig parses debugResponds only when a boolean", () => {
	const prev = process.env.PI_STT_AGENT_DIR;
	const dir = mkdtempSync(`${tmpdir()}/pi-stt-debugres-`);
	try {
		process.env.PI_STT_AGENT_DIR = dir;
		mkdirSync(join(dir, "ar-llm"), { recursive: true });
		writeFileSync(join(dir, "ar-llm", "stt.json"), JSON.stringify({ providers: { a: { model: "m", voice: "v", debugResponds: true }, b: { model: "m", voice: "v", debugResponds: "yes" } } }));
		const cfg = loadConfig();
		assert.equal(cfg.providers.a!.debugResponds, true);
		assert.equal(cfg.providers.b!.debugResponds, undefined, "non-boolean is dropped");
	} finally {
		if (prev === undefined) delete process.env.PI_STT_AGENT_DIR;
		else process.env.PI_STT_AGENT_DIR = prev;
		rmSync(dir, { recursive: true, force: true });
	}
});

test("loadConfig trims userNickname", () => {
	const prev = process.env.PI_STT_AGENT_DIR;
	const dir = mkdtempSync(`${tmpdir()}/pi-stt-nickname-`);
	try {
		process.env.PI_STT_AGENT_DIR = dir;
		mkdirSync(join(dir, "ar-llm"), { recursive: true });
		writeFileSync(join(dir, "ar-llm", "stt.json"), JSON.stringify({ userNickname: "  kapitan  ", providers: { p: { model: "m", voice: "v" } } }));
		const cfg = loadConfig();
		assert.equal(cfg.userNickname, "kapitan");
	} finally {
		if (prev === undefined) delete process.env.PI_STT_AGENT_DIR;
		else process.env.PI_STT_AGENT_DIR = prev;
		rmSync(dir, { recursive: true, force: true });
	}
});

test("loadConfig drops a blank userNickname", () => {
	const prev = process.env.PI_STT_AGENT_DIR;
	const dir = mkdtempSync(`${tmpdir()}/pi-stt-nickname-blank-`);
	try {
		process.env.PI_STT_AGENT_DIR = dir;
		mkdirSync(join(dir, "ar-llm"), { recursive: true });
		writeFileSync(join(dir, "ar-llm", "stt.json"), JSON.stringify({ userNickname: "   ", providers: { p: { model: "m", voice: "v" } } }));
		const cfg = loadConfig();
		assert.equal(cfg.userNickname, undefined);
	} finally {
		if (prev === undefined) delete process.env.PI_STT_AGENT_DIR;
		else process.env.PI_STT_AGENT_DIR = prev;
		rmSync(dir, { recursive: true, force: true });
	}
});

test("normalizeVadEngine maps legacy aliases and rejects junk", () => {
	assert.equal(normalizeVadEngine("off"), "server");
	assert.equal(normalizeVadEngine("webrtc_fvad"), "fvad");
	assert.equal(normalizeVadEngine("fvad"), "fvad");
	assert.equal(normalizeVadEngine("server"), "server");
	assert.equal(normalizeVadEngine("nonsense"), undefined);
});

test("loadConfig keeps a {file} prompt reference unresolved", () => {
	const prev = process.env.PI_STT_AGENT_DIR;
	const dir = mkdtempSync(`${tmpdir()}/pi-stt-promptsfile-`);
	try {
		process.env.PI_STT_AGENT_DIR = dir;
		mkdirSync(join(dir, "ar-llm"), { recursive: true });
		writeFileSync(join(dir, "ar-llm", "stt.json"), JSON.stringify({
			providers: { p: { model: "m", voice: "v", prompts: { unattended: { file: "~/prompts/u.md" }, dictate: "inline" } } },
		}));
		const cfg = loadConfig();
		assert.deepEqual(cfg.providers.p!.prompts, { unattended: { file: "~/prompts/u.md" }, dictate: "inline" });
	} finally {
		if (prev === undefined) delete process.env.PI_STT_AGENT_DIR;
		else process.env.PI_STT_AGENT_DIR = prev;
		rmSync(dir, { recursive: true, force: true });
	}
});

test("renderPromptTemplate substitutes known tokens and leaves unknown ones", () => {
	assert.equal(renderPromptTemplate("Hi {{ name }}", { name: "Ada" }), "Hi Ada");
	assert.equal(renderPromptTemplate("Hi {{name}} and {{ name }}", { name: "Ada" }), "Hi Ada and Ada");
	assert.equal(renderPromptTemplate("Hi {{ name }}", {}), "Hi {{ name }}");
	assert.equal(renderPromptTemplate("a {{x}} b {{y}}", { x: "1" }), "a 1 b {{y}}");
});

test("languageName gives the English name of a known code", () => {
	assert.equal(languageName("en"), "English");
	assert.equal(languageName("it"), "Italian");
	assert.equal(languageName("pt"), "Portuguese");
	// Codes are case- and whitespace-insensitive, as /stt-settings lowercases them.
	assert.equal(languageName("  EN "), "English");
});

test("languageName rejects codes outside LANGUAGE_CODES", () => {
	// Intl.DisplayNames resolves near-misses ("eng" -> "English", "xx-YY" ->
	// "xx (YY)"); the whitelist keeps those out so a typo cannot invent a language.
	assert.equal(languageName("eng"), undefined);
	assert.equal(languageName("en-US"), undefined);
	assert.equal(languageName("xx-YY"), undefined);
	assert.equal(languageName(""), undefined);
	assert.equal(languageName(undefined), undefined);
	// Every documented code has a distinct name that is not the bare code.
	const names = LANGUAGE_CODES.map((c) => languageName(c));
	for (const name of names) assert.ok(name, "each documented code resolves to a name");
	assert.equal(new Set(names).size, names.length, "language names are distinct");
});

test("promptLanguage supplies {{ language }} only for a known code", () => {
	assert.deepEqual(promptLanguage("en"), { language: "English" });
	assert.deepEqual(promptLanguage("zz"), {});
	assert.deepEqual(promptLanguage(undefined), {});
});

test("resolvePromptSource passes inline text through", () => {
	assert.deepEqual(resolvePromptSource(undefined, {}), {});
	assert.deepEqual(resolvePromptSource("inline", {}), { text: "inline" });
});

test("resolvePromptSource reads a file and substitutes variables", () => {
	const prev = process.env.PI_STT_AGENT_DIR;
	const dir = mkdtempSync(`${tmpdir()}/pi-stt-readfile-`);
	try {
		process.env.PI_STT_AGENT_DIR = dir;
		mkdirSync(join(dir, "ar-llm"), { recursive: true });
		writeFileSync(join(dir, "ar-llm", "persona.md"), "You are {{ user_nickname }}. Speak tersely.");
		const got = resolvePromptSource({ file: join(dir, "ar-llm", "persona.md") }, { user_nickname: "Ada" });
		assert.equal(got.text, "You are Ada. Speak tersely.");
		assert.equal(got.warning, undefined);
	} finally {
		if (prev === undefined) delete process.env.PI_STT_AGENT_DIR;
		else process.env.PI_STT_AGENT_DIR = prev;
		rmSync(dir, { recursive: true, force: true });
	}
});

test("resolvePromptSource resolves a relative path against the config dir", () => {
	const prev = process.env.PI_STT_AGENT_DIR;
	const dir = mkdtempSync(`${tmpdir()}/pi-stt-relpath-`);
	try {
		process.env.PI_STT_AGENT_DIR = dir;
		mkdirSync(join(dir, "ar-llm"), { recursive: true });
		writeFileSync(join(dir, "ar-llm", "persona.md"), "Name: {{ user_nickname }}");
		const got = resolvePromptSource({ file: "persona.md" }, { user_nickname: "Ada" });
		assert.equal(got.text, "Name: Ada");
	} finally {
		if (prev === undefined) delete process.env.PI_STT_AGENT_DIR;
		else process.env.PI_STT_AGENT_DIR = prev;
		rmSync(dir, { recursive: true, force: true });
	}
});

test("resolvePromptSource warns and returns no text for a missing file", () => {
	const prev = process.env.PI_STT_AGENT_DIR;
	const dir = mkdtempSync(`${tmpdir()}/pi-stt-missing-`);
	try {
		process.env.PI_STT_AGENT_DIR = dir;
		mkdirSync(join(dir, "ar-llm"), { recursive: true });
		const got = resolvePromptSource({ file: join(dir, "ar-llm", "nope.md") }, {});
		assert.equal(got.text, undefined);
		assert.match(got.warning, /nope\.md/);
	} finally {
		if (prev === undefined) delete process.env.PI_STT_AGENT_DIR;
		else process.env.PI_STT_AGENT_DIR = prev;
		rmSync(dir, { recursive: true, force: true });
	}
});
