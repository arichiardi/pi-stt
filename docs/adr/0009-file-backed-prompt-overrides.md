# ADR 0009 - File-backed prompt overrides in stt.json

**Status:** accepted. Extends the per-mode prompt overrides
(`settings.prompts[mode]`), which let a provider entry replace a mode's
built-in instructions from `stt.json`. This ADR decides *how* the override
text is supplied: inline, or read from a file on disk.

## Context

Prompt overrides are inline strings in `stt.json`. The unattended default is
a ~5.8 KB persona (the Codex backend prompt plus the realtime start
instructions). Inlining it turns `stt.json` into one long escaped line: hard
to read, hard to edit, and hostile to diffs and version control. Editing a
prompt should happen in a real file — multi-line, in the user's editor,
trackable in git.

Three constraints shape the design:

- The config is reloaded at every session start (`start()` calls
  `loadConfig()`), and the prompt file is read when the session builds its
  instructions. That is the lever for "edit the file, the next session uses
  it", with no pi reload.
- `updateProvider` rewrites `stt.json` on any settings change (voice, model,
  ...). Resolving a `{ "file": ... }` override to text while loading would
  let that re-save write the resolved text back and destroy the reference. The
  config must keep the raw form and resolve at the point of use.
- `buildModeInstructions` (`src/modes.ts`) is pure and receives the override
  as a plain string. Disk reads must stay at the config boundary
  (`src/config.ts`), per the repo rule that side effects live at the
  boundaries.

The alternative — a convention that auto-loads
`<agentDir>/ar-llm/prompts/<mode>.md` when present — was considered and set
aside. It is implicit, hard to discover and to disable, and it collides with
the explicit `prompts[mode]` entry. An explicit reference keeps `stt.json`
the single source of truth for what a session will use.

## Decision

`prompts[mode]` accepts either form:

```json
"prompts": {
  "unattended": { "file": "~/prompts/unattended.md" }
}
```

- an inline string (unchanged, backward compatible), or
- an object `{ "file": "<path>" }`, whose contents become the override.

The config keeps the raw form — a string or a `{ "file": ... }` object — and
resolution (read the file, render the template) happens at the point of use,
when the session builds its instructions. Resolution helpers live in
`src/config.ts`:

- **Paths.** `~` expands to the home directory; absolute paths are used as
  given; relative paths resolve against the directory that holds `stt.json`
  (`<agentDir>/ar-llm/`), so a prompt can sit next to the config.
- **Templating.** File content is a template. A minimal `{{ var }}`
  substitution runs against a small variable map — `user_first_name` for now —
  and unknown tokens are left untouched, so a typo stays visible instead of
  being silently blanked. No template engine (conditionals, loops, filters):
  a system prompt needs variable substitution, not logic, and not a
  dependency.
- **Failure degrades open.** A missing or unreadable file is logged to the
  debug log and the mode falls back to its built-in default; a session never
  fails to start because of a prompt file.
- **Precedence is unchanged.** A `prompts[mode]` override — inline or file —
  still wins over the provider `prompt`, which wins over the built-in
  default. The file is only another way to supply the per-mode override, not
  a new precedence level.

File reads happen only for paths the user writes in their own config. There
is no directory scanning and no implicit discovery.

## Consequences

- Positive: prompts become real, editable, diffable files; the large
  unattended persona leaves `stt.json` and stops being an escaped one-liner.
- Positive: `src/config.ts` stays the disk-I/O boundary and
  `buildModeInstructions` stays pure; tests can point `prompts[mode]` at a
  temp file and assert the fallback.
- Positive: because the config reloads each session, editing the file takes
  effect on the next `/stt-live` without a pi reload.
- Negative: a wrong path fails open to the built-in default, so a typo is
  silent unless the debug log is checked; the warning must be clear about
  which file was skipped and why.
- Negative: file content is used verbatim apart from the `{{ var }}`
  substitution; there is no merging of a file with inline text (one form per
  mode).
- Out of scope: the provider-level `prompt` field stays inline-only for now;
  it can adopt the same `{ "file": ... }` form if the need appears.