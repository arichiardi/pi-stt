/**
 * pi renderers for the voice transcript (data -> TUI).
 *
 * - markdown transformer: hide the `<realtime_delegation>` envelope, show the
 *   spoken request with a mic marker.
 * - message renderer (unattended): a dim `[USER]`/`[VOICE]` line in the session
 *   stream; the content also reaches the model context.
 * - entry renderer (debug): a mic line in the console; TUI only, never in the
 *   model context.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Box, Text } from "@earendil-works/pi-tui";
import { unwrapDelegation } from "../delegation.ts";

/** Custom entry type for the debug mic lines. */
export const TRANSCRIPT_ENTRY = "voice-transcript";
/** Custom message type for the unattended transcript lines. */
export const VOICE_SPEECH_MESSAGE = "voice-speech";

export function registerVoiceRenderers(pi: ExtensionAPI): void {
	// Hide the delegation XML in the transcript, showing only the spoken request.
	pi.registerMarkdownTransformer((markdown) => {
		const unwrapped = unwrapDelegation(markdown);
		if (unwrapped === undefined) return markdown;
		return `🎙️ ${unwrapped}`;
	});

	pi.registerMessageRenderer(VOICE_SPEECH_MESSAGE, (message, { outputPad }, theme) => {
		const content = typeof message.content === "string" ? message.content : "";
		const [prefix, ...rest] = content.split(" ");
		const label = prefix === "[VOICE]" ? "🔊 voice" : "🎙️ you";
		const box = new Box(outputPad, 1, (t) => theme.bg("customMessageBg", t));
		box.addChild(new Text(`${theme.fg("dim", label)} ${rest.join(" ")}`, 0, 0));
		return box;
	});

	pi.registerEntryRenderer(TRANSCRIPT_ENTRY, (entry, _options, theme) => {
		const data = (entry as { data?: { role?: string; text?: string } }).data;
		if (!data?.text) return undefined;
		const prefix = data.role === "user" ? "🎙️ you" : "🔊 agent";
		return new Text(`${theme.fg("dim", prefix)} ${data.text}`, 0, 0);
	});
}
