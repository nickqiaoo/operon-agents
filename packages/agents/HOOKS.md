# User hooks

Use hooks to add project context, review tool calls, or run checks when an agent stops.
The same engine handles Operon configuration, enabled plugins and imported Claude Code settings.

## Load a trusted settings file

```ts
import { createLocalHarness } from "operon-agents";
import { homedir } from "node:os";
import { join } from "node:path";

const harness = await createLocalHarness({
  watchSettings: true, // Optional. Omit to read once at startup.
  claudeHookSettings: [
    join(homedir(), ".claude", "settings.json"),
    ".claude/settings.json",
    ".claude/settings.local.json",
  ],
});
```

Only include files you trust to run commands. The local preset reads the listed files in order
at harness creation. Paths starting with `~/` resolve from the user home directory. Other
relative paths resolve from the process working directory. Their hooks
apply to **all sessions on that harness**. Use a separate harness or per-session configuration
when working with unrelated projects. Missing files are skipped. A settings file with
`disableAllHooks: true` disables the entire Claude settings import. Native and plugin hooks
remain independent. No Claude settings are discovered automatically.

To inspect diagnostics before enabling hooks, use `await loadClaudeHooks(paths)` or
`parseHooksDocument(json)`. Both return `{ hooks, diagnostics }`. With a custom host, pass
the hooks to `defaultCapabilities({ session: ctx, hooks })` or set `config.defaults.hooks`.
Session `hooks` override the harness defaults. A host using its own `sessionCapabilities`
factory is responsible for wiring the capability.

## Change hooks during a session

With `watchSettings: true`, the local preset watches only the listed Claude settings files.
Anyone who can edit one of those files can supply commands to future events. Use paths you
trust throughout the session. Native TOML, MCP configuration and skills are outside this watch.
Node checks file metadata every 500 ms and waits for one quiet second before reading changes.
Creation, replacement and deletion all work, including files in newly created directories.
The harness logs invalid edits and keeps the last valid version. Close the harness to stop watching.

Each open session reviews a valid change using its **current** `ConfigChange` handlers.
The input includes the absolute `file_path` and a `source` matching one of the following.

- `user_settings` for `~/.claude/settings.json`
- `local_settings` for a file named `settings.local.json`
- `project_settings` for other listed paths

Exit 2 or return `{"decision":"block"}` to keep that session's previous version of the file.
A veto applies to that session alone. Other files can still update independently. New sessions
start with the latest valid files, including edits vetoed by an older session.
A veto leaves the edit on disk.

A trusted host can also synchronously replace the open session's configured hooks.

```ts
const session = await harness.sessions.create();
session.updateHooks([{ event: "PreToolUse", matcher: "^Write$", command: "node check.mjs" }]);
session.updateHooks([]); // Clear the session layer.
```

This API replaces the resolved session configuration layer (`config.hooks`, including inherited
defaults) in memory. The local preset's explicit `hooks` still run first, followed by session
hooks, file imports and plugin hooks. The API does not write to disk or trigger `ConfigChange`.
A custom capability factory must include `userHooksCapability` to support it.

Both paths affect the next event, even within a running turn. An event in progress finishes
with the handlers it started with. Updates preserve consumed `once` handlers and never replay
`SessionStart`. Reopening a session uses its stored configuration and the harness's current imports.

## Review a tool call

A settings file can require confirmation before a write or edit.

```json
{
  "hooks": {
    "PreToolUse": [{
      "matcher": "Write|Edit",
      "hooks": [{
        "type": "command",
        "command": "node .agents/check-write.mjs",
        "timeout": 10,
        "onFailure": "block"
      }]
    }]
  }
}
```

The following script asks for approval for Markdown files. It reads a single JSON object
from stdin and writes a single JSON object to stdout.

```js
import { readFileSync } from "node:fs";
const { tool_input } = JSON.parse(readFileSync(0, "utf8"));
if ((tool_input.file_path ?? tool_input.path)?.endsWith(".md")) {
  console.log(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "ask",
      permissionDecisionReason: "Review changes to documentation."
    }
  }));
}
```

Native TOML still accepts flat entries in `.agents/config.toml`.

```toml
[[hooks]]
event = "PreToolUse"
matcher = "^(Write|Edit)$"
command = "node .agents/check-write.mjs"
timeout = 10000
onFailure = "block"
```

- Nested settings use seconds for `timeout`. Native TOML and typed `HookDef` values use
  milliseconds. The default timeout is 30 seconds.
- Nested command handlers use exit 2 and stderr for a veto. Other nonzero exits are
  nonblocking by default, and so are timeouts, connection errors and invalid replies.
  Flat native hooks are the opposite: every one of these is a veto at a blocking event.
  Set `onFailure` to `block` or `continue` to choose for a handler in either format.
- `matcher` supports a name, a pipe-separated list, a regular expression, or `*`.
  Simple names in nested settings match exactly. Native matchers remain regular expressions.
  `if` on a tool hook uses Operon's permission pattern matcher against the resolved plan.
- `once` consumes a handler on its first match in an open session. `async` starts the handler
  without waiting. Async output cannot veto, grant permission or rewrite a call.
- Hooks run in registration order. A denial ends the review. An ask takes precedence over
  an allow. A rewrite replaces the input object and re-enters validation and permission
  checks. The selected environment stays fixed. A pending approval preserves the reviewed
  inputs and vetoes across process restarts.

## Events and outputs

Every handler receives `hook_event_name`, `session_id`, `cwd` and the Operon `permission_mode`.
Tool events include `tool_name`, `tool_input` and `tool_use_id`. Nested settings also receive
`file_path` for Read, Write and Edit. Multi-environment calls include `environment` and
`environment_cwd`. Commands run in the session's root environment, with `CLAUDE_PROJECT_DIR`
set to its working directory. Use `environments` to limit a handler to named targets.

| Event | Matcher | Behavior |
| --- | --- | --- |
| SessionStart | startup or resume | Inject plain stdout or `additionalContext` as a reminder |
| SessionEnd | other | Run on close |
| ConfigChange | settings source | Veto a watched settings file update for this session |
| UserPromptSubmit | none | Block a fresh or queued user prompt, or add context |
| PreToolUse | tool | Return `permissionDecision` (allow, ask, deny), `permissionDecisionReason`, `updatedInput` or `additionalContext` |
| PermissionRequest | tool | Return `decision.behavior` (allow or deny) with optional `updatedInput` on allow or `message` on deny |
| PermissionResult | tool | Observe an Operon permission decision |
| PermissionDenied | tool | Observe refusals |
| PostToolUse | tool | Read the Operon `tool_response`, append feedback or replace an MCP result with `updatedMCPToolOutput` |
| PostToolUseFailure | tool | Observe errors and permission refusals |
| Stop, SubagentStop | none, agent type | Return `decision: "block"` with a reason to request one more turn per frame. Check `stop_hook_active` and `last_assistant_message` |
| StopFailure | error category | Observe a failed root turn with `error_details` |
| SubagentStart | agent type | Add child-only context |
| PreCompact | manual or auto | Veto a full compaction |
| PostCompact | trigger | Observe `compact_summary` and token counts |
| Notification | notification type | Observe warnings, errors and permission prompts. Native matchers use the message |

Put event-specific fields inside `hookSpecificOutput` and include the matching `hookEventName`.
Top-level `decision: "block"`, `reason` and `systemMessage` are also recognized.
An allow can satisfy the ordinary fallback prompt. Explicit deny rules, human-only asks
and protected-path checks still apply. Post-tool feedback cannot undo a completed side effect.

## HTTP and model handlers

HTTP and model handlers run through host resources. The host must opt in through
`hookRuntime` on `createLocalHarness`, `defaultCapabilities` or the second argument
of `userHooksCapability`. The HTTP body and model prompt can contain private tool data.

- `http` sends the event as a JSON POST to an exact origin in `httpOrigins`. Redirects are
  rejected. Header variables must be listed in the handler's `allowedEnvVars` and supplied
  in the host's `httpEnv`. Use a dedicated origin and credentials for trusted hooks.
- `prompt` calls a model selected by the host's `resolveModel(name)`. `$ARGUMENTS` expands
  to the input JSON. Without a placeholder, the input follows the prompt.
- `agent` runs an isolated reviewer with the same resolver, a ten-step limit and only the
  tools explicitly supplied in `agentTools`. Prefer read-only tools. The reviewer does
  not inherit the parent transcript, grants or hooks.
- Model handlers return `{"ok":true}` or `{"ok":false,"reason":"..."}`. They can veto
  but cannot grant permission or replace arguments.

## Compatibility boundary

This covers the events and handler types listed above. Claude-specific transcript files,
environment persistence via `CLAUDE_ENV_FILE`, interactive hook dialogs, MCP handlers,
worktree events and persistent permission updates are outside this API.
Use `parseHooksDocument` to check unsupported events before importing a configuration.
