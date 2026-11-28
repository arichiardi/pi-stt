/**
 * Transcript routing, from the mode spec (data, not branches).
 *
 * The destination per speaker is a `TranscriptTarget` on the mode spec:
 * - `editor`: append to the pi editor; ENTER submits it as a normal turn;
 * - `session`: a visible `[USER]`/`[VOICE]` message in the session stream
 *   (no turn), so the agent evaluates it in the model context;
 * - `turn`: the transcript becomes a user turn for the pi agent
 *   (hands-free; delivery policy decided by the sink);
 * - `entry`: a mic line in the console (TUI only, never in the model context);
 * - `none`: drop it.
 */

import type { TranscriptTarget, VoiceModeSpec } from "../modes.ts";

export type { TranscriptTarget };

/** Who spoke. */
export type SpeechRole = "user" | "agent";

export interface TranscriptSink {
	/** Append a custom entry (debug mic line). */
	appendEntry(data: { role: SpeechRole; text: string }): void;
	/** Send a visible voice message (delivery policy decided by the sink). */
	sendMessage(content: string): void;
	/** Send the transcript as a user turn for the pi agent (delivery policy decided by the sink). */
	sendTurn(content: string): void;
	/** Editor text access (dictation mode). */
	setEditorText(text: string): void;
	getEditorText?(): string;
}

/** Label prefix for a session message, per speaker. */
export function speechPrefix(role: SpeechRole): string {
	return role === "user" ? "[USER]" : "[VOICE]";
}

/** Route one consolidated transcript according to the mode spec. */
export function routeTranscript(role: SpeechRole, text: string, spec: VoiceModeSpec, sink: TranscriptSink): void {
	const trimmed = text.trim();
	if (!trimmed) return;
	const target = role === "user" ? spec.userTranscript : spec.agentTranscript;
	if (target === "none") return;
	if (target === "editor") {
		const current = (sink.getEditorText?.() ?? "").trimEnd();
		sink.setEditorText(current ? `${current} ${trimmed}` : trimmed);
		return;
	}
	if (target === "entry") {
		sink.appendEntry({ role, text: trimmed });
		return;
	}
	if (target === "turn") {
		sink.sendTurn(`${speechPrefix(role)} ${trimmed}`);
		return;
	}
	sink.sendMessage(`${speechPrefix(role)} ${trimmed}`);
}
