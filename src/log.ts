/**
 * Debug logging (ar-llm extensions house pattern, see ~/git/ar-llm/extensions).
 *
 *   PI_STT_DEBUG=1              enable ("true" also works)
 *   PI_STT_DEBUG_LOG=/path      point the log elsewhere (also enables)
 *
 * Default path: <tmpdir>/ar-llm/pi-stt.log. File only, never the console:
 * console output corrupts the pi TUI.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const DEBUG =
	process.env.PI_STT_DEBUG === "1" ||
	process.env.PI_STT_DEBUG === "true" ||
	process.env.PI_STT_DEBUG_LOG !== undefined;

const AR_LLM_TMP = path.join(os.tmpdir(), "ar-llm");
const DEBUG_LOG = process.env.PI_STT_DEBUG_LOG ?? path.join(AR_LLM_TMP, "pi-stt.log");

export function log(msg: string): void {
	if (!DEBUG) return;
	fs.mkdirSync(path.dirname(DEBUG_LOG), { recursive: true });
	fs.appendFileSync(DEBUG_LOG, `${new Date().toISOString()} ${msg}\n`);
}
