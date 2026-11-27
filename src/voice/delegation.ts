/**
 * Delegation controller: routes the voice model's `background_agent` call to
 * the pi session. Owns the `activeCall` state (idle -> working -> done).
 *
 * - delegation off (spec): the answer stays on the realtime endpoint;
 * - idle: start the turn; the result returns at the end of the run;
 * - a task is already active: steer it, with an immediate ack.
 *
 * The pi/session operations are injected, so the state machine is unit
 * testable without a live session.
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { STEER_ACK, wrapDelegation } from "../delegation.ts";
import { modeRespondsAudio, type VoiceModeSpec } from "../modes.ts";

export interface DelegationActions {
	/** Reply to a `background_agent` call. `respond` requests a spoken follow-up. */
	reply(callId: string, text: string, respond: boolean): void;
	/** Send a user turn to the pi session. `steer` redirects the active task. */
	sendTurn(turn: string, steer: boolean): void;
	/** True when no agent turn is in progress. */
	isIdle(ctx: ExtensionContext): boolean;
	/** Enter the working phase (view + status). */
	enterWorking(ctx: ExtensionContext): void;
}

export class DelegationController {
	private readonly actions: DelegationActions;
	private activeCall: string | undefined;

	constructor(actions: DelegationActions) {
		this.actions = actions;
	}

	/** The call id currently driving a pi turn, or undefined when idle. */
	get active(): string | undefined {
		return this.activeCall;
	}

	/** Clear the active call (teardown, or the run finished). */
	clear(): void {
		this.activeCall = undefined;
	}

	handle(spec: VoiceModeSpec, callId: string, prompt: string, ctx: ExtensionContext): void {
		if (spec.delegation === "off") {
			this.actions.reply(callId, spec.delegationRefusal, modeRespondsAudio(spec));
			return;
		}
		const turn = wrapDelegation(prompt);
		if (this.activeCall) {
			// Steer: the original call completes at the end of the run; this one gets only the ack.
			this.actions.sendTurn(turn, true);
			this.actions.reply(callId, STEER_ACK, true);
			return;
		}
		this.activeCall = callId;
		this.actions.enterWorking(ctx);
		try {
			this.actions.sendTurn(turn, !this.actions.isIdle(ctx));
		} catch (error) {
			this.activeCall = undefined;
			this.actions.reply(callId, `I could not start the task: ${(error as Error).message}`, true);
		}
	}
}
