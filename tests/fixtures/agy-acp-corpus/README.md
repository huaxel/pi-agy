# agy ACP corpus

Real `agy acp` JSON-RPC frames, captured once by `tests/acp-probe.ts` against
`agy 1.6.1` and replayed later without running the CLI. They exist because
`agy acp` is an undocumented-in-detail protocol: the probe had to confirm
session lifecycle, model/thought config, exact usage, permissions, and
cancellation before the ACP provider engine (plan 022) could be written.

- `index.json` — provenance, argv-shape notes, and hand-reviewable summaries.
- `<scenario>.jsonl` — one JSON-RPC frame per line:
  `{ at, scenario, direction, frame }`. `direction` is relative to the probe
  client: `to-agent` is what the client sent, `from-agent` is what agy wrote.
  Request ids are probe-local. `available_commands_update` is truncated to its
  first 3 entries (the rest are the local machine's skill names).

Workspace paths are replaced with `/workspace`, session ids with
`ACP-SESSION-N`, account-looking fields (`email`, `*secret*`, `tier`, …) with
`[redacted]`. Token-count fields are kept: they are usage measurements, not
credentials. Review recaptures before sharing: this is targeted redaction, not
a general secret scanner.

## Regenerating

```bash
npm run acp:probe -- discover   # initialize + session/new only; no model turn, no quota
npm run acp:probe -- capture    # full sequence; a few small model turns are billable
```

`capture` runs in a fresh temporary workspace and writes only after every
scenario finishes. After an agy upgrade, run both and review the diff.

## What the 1.6.1 capture established

- **Handshake** — `initialize` answers `protocolVersion: 1`, `authMethods`
  (`oauth-personal`, `gemini-api-key`, `agent-platform`), and capabilities:
  `loadSession`, `promptCapabilities` (image, audio, embeddedContext),
  `sessionCapabilities` (resume, close, load, list, additionalDirectories,
  fork), `mcpCapabilities.http: true`, and `_meta.antigravity`
  (`systemPrompt.append`, `autoReview`, `turnUsage`, `tier`).
- **Session creation** — `session/new { cwd, mcpServers }` returns `sessionId`,
  `models.availableModels` (every effort tier as its own id),
  `modes` (`default`, `accept-edits`, `auto`, `plan`), and `configOptions`:
  `model` (base family), `thought_level` (low/medium/high/xhigh), `mode`.
  Model and thinking level are separate options; both are set with
  `session/set_config_option { sessionId, configId, value, type: "id" }`.
- **Prompt** — `session/prompt { sessionId, prompt: [{ type: "text", text }] }`
  streams `session/update` (`user_message_chunk`, `agent_message_chunk`,
  `usage_update`, `available_commands_update`, `config_option_update`,
  `session_info_update`, `tool_call`, `tool_call_update`) and resolves with
  `{ stopReason, usage }`.
- **Exact usage** — the prompt result carries
  `usage { inputTokens, outputTokens, cachedReadTokens, cachedWriteTokens,
  thoughtTokens, totalTokens }`; the same numbers arrive in
  `usage_update._meta.antigravity.turnUsage`, and `usage_update` also reports
  context `used`/`size` (1 MiB window in this capture).
- **Resume** — `session/load { cwd, sessionId, mcpServers }` accepts the prior
  session id, returns the same session with its models/modes/configOptions, and
  the next prompt sees the earlier turn's answer.
- **Permissions** — a native shell call emits
  `session/request_permission { sessionId, toolCall, options }` where
  `toolCall` carries `name: "run_command"`, `args.CommandLine`,
  `kind: "execute"`, `status: "pending"`, and `options` is
  `allow` (`allow_once`) / `deny` (`reject_once`). The answer is
  `{ outcome: { outcome: "selected", optionId } }`; `tool_call` and
  `tool_call_update` updates follow.
- **Cancel** — a notification `session/cancel { sessionId }` makes the pending
  `session/prompt` resolve with `stopReason: "cancelled"`; the process stays
  alive for the next session/turn.

Still unverified by this capture: the exact `mcpServers` entry shape for an
HTTP bridge and whether agy lists the bridge catalog on an ACP session (plan
022 Step 0 item 9 / Step 2), plus permission behavior under
`--dangerously-skip-permissions` and deny rules.
