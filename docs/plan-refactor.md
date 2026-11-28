# Plan - data-driven refactor (ui / vad / pi), index as glue

**Goal:** split the voice session into data-driven modules and reduce `src/index.ts`
(954 lines today) to a glue layer: it wires config + mode spec + pipeline stages
together and registers the pi surfaces. No wire-protocol changes, no stt.json
changes, no behavior changes. The test suite stays green after every phase.

**Current shape (lines):**

| file | lines | problem |
|---|---|---|
| `src/index.ts` | 954 | mode logic, transcript routing, handoff, state, commands, renderers, lifecycle all in one closure |
| `src/realtime.ts` | 470 | protocol: fine. Session shape is already data (`SessionUpdateOptions`) |
| `src/config.ts` | 374 | provider/config data: fine |
| `src/audio/vad.ts` | 338 | gate + scorers + WASM loader + resampler mixed; engine selection lives in `index.ts` |
| `src/audio.ts` | 296 | player/recorder: fine, small |
| `src/footer.ts` | 198 | phase→label/dot mapping duplicated in `phaseLabel()`, `render()`, `statusText()`; widget is the only UI consumer |
| `src/delegation.ts` | 83 | envelope + acks (pure): fine; the handoff *state machine* is in `index.ts` |
| `src/startup-context.ts` | 76 | pure: fine |
| `src/socket.ts` | 173 | transport: fine |

**Target data flow:**

```
mic frames ──▶ VadPipeline(cfg) ──▶ { frames, GateEvent[] }
                                            │
realtime socket ──▶ VoiceEvent[] ───────────┤
                                            ▼
                        VoiceController (state reducer + dispatch)
                         │           │            │           │
                        player   transcript   delegation    ui state
                                       router       controller
```

Every stage is a small module that consumes/produces data. `index.ts` instantiates
them once at start and forwards events.

---

## 1. `src/modes.ts` (new) - the mode table

One source of truth for the three modes. Behavior is data; the runtime interprets it.

```ts
export type TranscriptTarget = "editor" | "session" | "entry" | "none";

export interface VoiceModeSpec {
	id: VoiceMode;
	label: string;               // for /stt-live status
	experimental?: boolean;
	startedNote: string;         // start notification
	instructions: "persona" | "test" | "dictation";
	outputModalities: readonly string[];
	withTools: boolean;
	serverCreateResponse: boolean;
	clientCommitResponse: boolean;
	startupContext: boolean;
	userTranscript: TranscriptTarget;
	agentTranscript: TranscriptTarget;
	delegation: "on" | "off";
	delegationRefusal: string;   // used when the model calls anyway
	announcePrompts: boolean;    // ui_prompt_start → voice
}

export const VOICE_MODES: Record<VoiceMode, VoiceModeSpec> = { dictate, unattended, debug };
```

`src/index.ts` keeps only `DEFAULT_VOICE_MODE` and the `VoiceMode` type re-export.
Instruction builders (persona/test/dictation text) are three small functions in the
same file; `DICTATE_INSTRUCTIONS`/`DEBUG_INSTRUCTIONS` move in.

**Accept:** a new mode = one table entry + (optionally) one instruction builder.

## 2. UI (`src/ui/`) - render from tables, not branches

- `src/ui/phases.ts` - data table, single source for label/dot/dim:

  ```ts
  export const PHASES: Record<VoicePhase, { label: string; dot: "on" | "off"; dim: boolean }> = {
  	starting:   { label: "connecting", dot: "on",  dim: false },
  	listening:  { label: "listening",  dot: "on",  dim: false },
  	muted:      { label: "muted",      dot: "off", dim: true },
  	speaking:   { label: "speaking",   dot: "on",  dim: false },
  	working:    { label: "delegated",  dot: "on",  dim: false },
  	stopping:   { label: "stopping",   dot: "off", dim: true },
  };
  ```

- `src/ui/widget.ts` - `VoiceWidget` (moved from `footer.ts`). Renders one line:
  `  <dot> <label>  <mic bars>` from `PHASES`. Drops the dead output-bar path
  (`outHistory`/`outEnv`/`outLevelAt` are no longer consumed).
- `src/ui/status.ts` - `statusText` from `PHASES` (`voice <dot> <label>`).
- `src/ui/render.ts` - the pi renderers moved out of `index.ts`: entry renderer
  (🎙️ line, debug mode), message renderer (`[USER]`/`[VOICE]` line, unattended),
  markdown transformer (delegation unwrap).
- `src/footer.ts` is deleted; meter/wave/level scale/AutoGain move to
  `src/ui/wave.ts` (pure functions, already unit-tested).

**Accept:** no phase switch in rendering code; `test/footer.test.ts` renamed
`test/ui.test.ts` and green.

## 3. VAD (`src/audio/`) - pipeline builder + scorer registry + pre-VAD stage chain

**Requirement (locked):** the path from mic frame to VAD is a chain of stages.
Noise reduction and/or volume normalization will be added before VAD later to
improve reliability. None are implemented now; the architecture must make adding
one a data change.

```ts
// src/audio/pipeline.ts (new)
export interface PreVadStage {
	readonly name: string;
	process(frame: Buffer): Buffer;   // 20 ms PCM16 24 kHz in, same shape out
	reset?(): void;
	dispose?(): void;
}

export interface VadPipeline {
	readonly label: string;   // "fvad · wasm" | "rms" | "server" (+ stage names)
	push(frame: Buffer): { frames: Buffer[]; events: readonly GateEvent[] };
	reset(): void;
	dispose(): void;
}
export function createVadPipeline(
	cfg: VadSettings,
	stages: readonly PreVadStage[],   // today: []
	deps: ScorerDeps,
): VadPipeline;
```

`push` runs the stage chain in order, then the gate. Engine off → pass-through
pipeline (label `server`), stages still apply (they are audio quality, not VAD).
The scorer selection becomes a registry:
`{ fvad: (mode, onWarn) => loadFvad(...), rms: () => new RmsScorer() }`.

- `src/audio/vad.ts` keeps `SpeechGate`, `RmsScorer`, the WASM loader, and the
  resampler (pure, already tested). The `deps.createScorer`/`deps.createGate`
  injection points in `index.ts` are replaced by `ScorerDeps` on the pipeline
  (still injectable for tests).
- `index.ts` loses the `gate`/`scorer` branching: always
  `const { frames, events } = pipeline.push(frame)`; it builds the stage list
  from config (today an empty list).

**Accept:** `test/vad.test.ts` green; `vadLabel` comes from `pipeline.label`;
a future stage = implement `PreVadStage` + one entry in the stage list.

## 4. pi integration (`src/voice/`) - routers and controllers

- `src/voice/transcript.ts`:

  ```ts
  export function routeTranscript(
  	target: TranscriptTarget, role: "user" | "agent", text: string,
  	pi: ExtensionAPI, ctx: ExtensionContext, deliverAsNextTurn: boolean,
  ): void;
  ```

  The four targets are four small functions selected by data. Replaces
  `recordTranscript` in `index.ts`.
- `src/voice/delegation.ts` - handoff state machine moved out of `index.ts`
  (today: `activeCall`, steer-vs-start, `agent_end` completion, refusal):

  ```ts
  export class DelegationController {
  	constructor(private spec: Pick<VoiceModeSpec, "delegation" | "delegationRefusal">,
  		private pi: ExtensionAPI, private session: () => RealtimeSession | undefined) {}
  	activeCall?: string;
  	handle(callId: string, prompt: string, busy: boolean): void;  // start / steer / refuse
  	onRunEnd(messages: readonly AgentMessage[]): void;            // [BACKEND] + ack + response
  }
  ```

  `wrapDelegation`/`unwrapDelegation`/acks/`finalAnswerText` stay in
  `src/delegation.ts` (pure).
- `src/voice/state.ts` - the phase state machine as a reducer, so UI and status
  are pure functions of state:

  ```ts
  export type VoiceUiEvent =
  	| { type: "started" } | { type: "stopped" }
  	| { type: "mute"; muted: boolean }
  	| { type: "audio" } | { type: "audioPlayedOut" }
  	| { type: "bargeIn" } | { type: "delegate" } | { type: "delegatedDone" };
  export function reduceUiState(s: VoiceUiState, e: VoiceUiEvent): VoiceUiState;
  ```
- `src/voice/commands.ts` - the `/stt-live` command built from the mode table:
  completions = `start/stop/mute/unmute/status` + mode ids from
  `VOICE_MODES`; description generated from the labels; the handler body is the
  same switch, delegating to `start(mode)`/`teardown`/`toggleMute`.

**Accept:** no `pi.sendMessage`/`appendEntry`/`setEditorText`/`sendUserMessage`
call outside `src/voice/` and `src/ui/render.ts`.

## 5. `src/index.ts` - glue only (~250 lines)

- module state: `config`, `mode` spec, `session`, `recorder`, `player`,
  `echo`, `pipeline`, `delegation`, ui state, mic-level accumulators;
- `start(mode)`: resolve provider → build instructions/updateOptions **from the
  spec** → open echo/recorder/player → `createVadPipeline` → `RealtimeSession`;
- `handleEvent(event)`: forward to player, transcript router, delegation
  controller, ui reducer - one line per case, no mode branches;
- registrations: command (from `commands.ts`), f9 shortcut, renderers
  (from `ui/render.ts`), `agent_end`/`ui_prompt_start` (guarded by
  `spec.announcePrompts`)/`session_shutdown`.

## 6. Target layout

```
src/
  index.ts            glue: wiring + registrations + lifecycle   (~250)
  modes.ts            mode table + instruction builders
  config.ts           (unchanged)
  realtime.ts         (unchanged)
  socket.ts           (unchanged)
  echo.ts             (unchanged)
  delegation.ts       (unchanged: envelope + acks, pure)
  startup-context.ts  (unchanged)
  prompts.ts          (unchanged)
  previews.ts         (unchanged)
  audio/
    audio.ts          (moved from src/audio.ts)
    vad.ts            gate + scorers + loader (unchanged)
    pipeline.ts       NEW pipeline builder + scorer registry
  voice/
    transcript.ts     NEW target router
    delegation.ts     NEW handoff controller
    state.ts          NEW ui state reducer
    commands.ts       NEW /stt-live command from the mode table
  ui/
    phases.ts         NEW phase table
    wave.ts           meter/wave/scale/AutoGain (from footer.ts)
    widget.ts         VoiceWidget (from footer.ts)
    status.ts         statusText (from footer.ts)
    render.ts         NEW entry/message renderers + transformer
```

---

## Progress (unattended run)

- [x] commit: session modes + one-line voice status (working tree)
- [x] commit: docs/plan-refactor.md
- [x] phase 1: `src/modes.ts` mode table; index reads the spec
- [x] phase 2: `src/ui/` extraction (phases table, widget, status, renderers, wave)
- [x] phase 3: `src/audio/pipeline.ts` (pre-VAD stage chain + scorer registry)
- [x] phase 4: `src/voice/transcript.ts` + `src/voice/delegation.ts`
- [x] phase 5: `src/voice/state.ts` reducer
- [x] phase 6: `src/voice/commands.ts` from the mode table
- [x] phase 7: glue cleanup + ADR 0005

Each phase commits separately with the suite green.

## Phases (each ships green)

| # | phase | moves | tests |
|---|---|---|---|
| 1 | mode table | `modes.ts`; `index.ts` reads the spec instead of `if (mode === ...)` | integration green |
| 2 | ui extraction | `ui/*` from `footer.ts` + renderers from `index.ts`; drop dead output-bar path | `test/ui.test.ts` + integration |
| 3 | vad pipeline | `audio/pipeline.ts` with the pre-VAD stage chain (empty for now); remove gate/scorer branching in `index.ts` | `test/vad.test.ts` + integration |
| 4 | pi routers | `voice/transcript.ts`, `voice/delegation.ts` | integration |
| 5 | state reducer | `voice/state.ts`; widget/status consume reduced state | new reducer unit tests + integration |
| 6 | commands from table | `voice/commands.ts` | integration |
| 7 | glue cleanup | delete `footer.ts`, dead code; ADR 0005 records the final shape | full suite |

## Risks / notes

- **pi API surface** (`sendUserMessage`, `sendMessage`, `appendEntry`,
  `setEditorText`, renderers) touches many modules; keep it inside
  `src/voice/` + `src/ui/render.ts` so an pi release change is one diff.
- **Open question (debug tools):** today debug keeps `withTools: true` with a
  refusal backstop. Recommend `withTools: false` for debug (the model is told to
  chat only); keep `delegationRefusal` as a backstop either way.
- **No behavior changes:** same transcripts, same handoff, same wire format.
  Renames only inside the repo.
- **Typecheck:** the project `node_modules` types are stale (37 pre-existing
  errors against the 1.7.0 runtime API). The test suite is the source of truth;
  do not chase those errors during the refactor.

## Outcome (done, ADR 0005)

All seven phases shipped green, one commit each. Final shape:

| module | responsibility |
|---|---|
| `src/modes.ts` | `VOICE_MODES` table (`VoiceModeSpec`), instruction builder, `defaultBasePrompt` |
| `src/ui/phases.ts` | `PHASES` table (label/dot/colors) + `VoiceViewState` |
| `src/ui/wave.ts` | pure meter/wave math (dB scale, AutoGain, envelope) |
| `src/ui/widget.ts` | one-line editor widget, driven by `PHASES` |
| `src/ui/status.ts` | footer status text from `PHASES` |
| `src/ui/render.ts` | pi renderers (markdown, `[USER]`/`[VOICE]` message, debug mic entry) |
| `src/audio/pipeline.ts` | `VadPipeline`: ordered pre-VAD stage chain (empty now) + gate; scorer registry |
| `src/voice/transcript.ts` | `routeTranscript` (target from the spec) |
| `src/voice/delegation.ts` | `DelegationController` (active-call state machine, injected actions) |
| `src/voice/state.ts` | `nextView` reducer (phase from events; mute/delegation as inputs) |
| `src/voice/commands.ts` | `/stt-live` action list, completions, description, usage hint from the table |
| `src/index.ts` | glue: session lifecycle, audio wiring, pi command/event registration (~820 lines, was 954) |

Notes on the delivery:

- **Debug tools resolved:** `withTools: false` for debug (the open question
  above). The refusal reply stays as a backstop.
- **Pre-VAD chain locked:** `VadPipeline.push` runs the stage list, then the
  gate. Adding noise reduction / volume normalization later is a data change
  (a `PreVadStage` entry), and the meter can keep seeing raw mic while the
  gate scores processed audio.
- **`footer.ts` deleted**; its meter math moved to `ui/wave.ts` and its tests
  to `test/ui.test.ts` (phase-table and status cases added).
- **Dead output-bar path removed** (`outSchedule`/`outLevelAt`); the widget
  only draws the mic wave and `scheduleOutput` just advances the playhead.
- New unit coverage: `test/modes.test.ts`, `test/pipeline.test.ts`,
  `test/voice.test.ts` (transcript routing, delegation controller, view
  reducer, command metadata).
