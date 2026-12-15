/**
 * Realtime prompts copied from the Codex realtime templates.
 * Same text = same delegation policy. Update alongside the source.
 */
import { readFileSync } from "node:fs";

const read = (name: string) => readFileSync(new URL(`./prompts/${name}`, import.meta.url), "utf8").trim();

/**
 * Render a prompt template by substituting `{{ key }}` tokens from a values map.
 *
 * Plain string substitution only: unknown tokens are left untouched, so a typo
 * in a template stays visible instead of being silently blanked. No conditionals
 * or loops; a system prompt needs variable substitution, not logic.
 */
export function renderPromptTemplate(template: string, values: Record<string, string>): string {
	return template.replace(/\{\{\s*(\w+)\s*\}\}/g, (match, key: string) =>
		Object.prototype.hasOwnProperty.call(values, key) ? values[key] : match,
	);
}

/** Voice model policy (backend_prompt.md). `{{ user_nickname }}` is substituted. */
export function backendPrompt(userNickname = "user", language?: string): string {
	return renderPromptTemplate(read("backend.md"), {
		user_nickname: userNickname,
		...promptLanguage(language),
	});
}

/**
 * Unattended-mode default (unattended.md). `{{ user_nickname }}` is substituted.
 * A known language code appends the Language section, built from the resolved
 * name rather than a `{{ language }}` token, so an unset or unknown code yields
 * no section at all instead of a literal token in the prompt the model reads.
 */
export function unattendedPrompt(userNickname = "user", language?: string): string {
	const base = renderPromptTemplate(read("unattended.md"), { user_nickname: userNickname });
	const name = languageName(language);
	if (!name) return base;
	const section =
		`## Language & Length\n\n` +
		`**Always respond in ${name}.** The user speaks ${name} - never reply in any other language. ` +
		`Even if the transcript appears in another language, use ${name}.`;
	return `${base}\n\n${section}`;
}

/** Language codes accepted by `/stt-settings language` and valid in stt.json. */
export const LANGUAGE_CODES = [
	"ar", "da", "de", "el", "en", "es", "fi", "fr", "he", "it",
	"ja", "ko", "nl", "pl", "pt", "sv", "tr", "zh",
] as const;

/**
 * English names for `{{ language }}`, from the platform locale data rather than a
 * hand-kept table. Displayed in English because these strings go into an English
 * prompt ("Transcribe in Italian"), whatever locale the host runs.
 */
const displayNames = new Intl.DisplayNames(["en"], { type: "language" });

/** The English name of a language code, or undefined when it is not a known code. */
export function languageName(code?: string): string | undefined {
	const normalized = code?.trim().toLowerCase() ?? "";
	// `Intl.DisplayNames` resolves almost anything: "eng" yields "English" and
	// "xx-YY" yields "xx (YY)". Only the documented codes are accepted, so an
	// unknown value leaves `{{ language }}` untouched instead of inventing a name.
	if (!(LANGUAGE_CODES as readonly string[]).includes(normalized)) return undefined;
	const name = displayNames.of(normalized);
	return name && name !== normalized ? name : undefined;
}

/**
 * Template values for a configured language code. An unknown or absent code
 * contributes nothing, so `{{ language }}` stays visible instead of being
 * silently blanked (same contract as `renderPromptTemplate`).
 */
export function promptLanguage(language?: string): Record<string, string> {
	const name = languageName(language);
	return name ? { language: name } : {};
}

/** Developer message at conversation start (realtime_start.md). */
export const START_INSTRUCTIONS = read("start.md");

/** Developer message at close (realtime_end.md). */
export const END_INSTRUCTIONS = read("end.md");

/** Built-in dictation instructions (dictate mode default). */
export const DICTATION_INSTRUCTIONS =
	"Dictation mode: you are the speech engine of a dictation interface. The user's words " +
	"are written into a text editor for the user to review and submit with ENTER. " +
	"Never speak, never produce output, never call any tool.";

/** Base instructions for debug mode; `responds` selects the behavior clause. */
export const DEBUG_INSTRUCTIONS_BASE =
	"Debug mode: the backend agent is not connected. Never call background_agent. " +
	"The user is testing the voice link; ";

/** Debug clause when the model answers in text (debug.responds). */
export const DEBUG_RESPONDS_HOW =
	"answer conversationally, in text only; the transcript of your answer is shown in " +
	"the console. Never speak.";

/** Debug clause for a pure transcription session (default). */
export const DEBUG_TRANSCRIBE_HOW = "the session transcribes your speech; the transcript is shown in the console.";
