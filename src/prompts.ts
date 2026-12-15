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

/** Voice model policy (backend_prompt.md). `{{ user_first_name }}` is substituted. */
export function backendPrompt(userFirstName = "there"): string {
	return renderPromptTemplate(read("backend.md"), { user_first_name: userFirstName });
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
