# Plan 022: ACP provider engine alongside stream-json

> **Executor instructions:** Read this entire plan, follow the steps in order, and run each verification. Do not improvise around STOP conditions. This plan is written against the tree at `2f9a7c6` plus uncommitted README/description edits.
>
> **Drift check (first):** `git diff --stat 2f9a7c6..HEAD -- extensions/lib/provider-driver.ts extensions/lib/provider.ts extensions/lib/config.ts extensions/commands.ts extensions/lib/relay-auth.ts` and `git status --short`. Compare the excerpts below with live code. Any material mismatch requires an updated plan before editing.

## Status

- **Priority:** P0 (competitive — `agy acp` is the protocol rivals advertise; see the package-listing comparison in the session that produced this plan)
- **Effort:** L (protocol probe + new driver + config/UI + corpus + live parity)
- **Risk:** MEDIUM (a second provider transport; existing users' conversations are engine-scoped)
- **Depends on:** an installed `agy` 1.6.x (local: 1.6.1, `/opt/homebrew/bin/agy`)
- **Category:** provider / protocol
- **Planned at:** commit `2f9a7c6`, 2026-12-22

## Repository and execution conventions

`@juanbenjumea/pi-agy` is an ESM TypeScript Pi extension distributed as source. Provider turns today run through a persistent `agy --input-format stream-json --output-format stream-json` child (`extensions/lib/provider-driver.ts:588`). The only ACP code in the tree is the sign-in relay (`extensions/lib/relay-auth.ts:163`, `initialize` → `authenticate`), which proves `agy acp` speaks newline-delimited JSON-RPC 2.0 over stdio.

Use explicit `.js` relative imports, strict types, `node:test`, and `node:assert/strict`. Tests resolve sibling TypeScript through `tests/resolve-hook.mjs`. Gate: `npm run gate` (also `npm run gate:portable` for the portable subset). Do not commit, push, publish, or merge without explicit authorization.

## Why this matters

Five of six listed agy providers present "official `agy acp`" as their headline (the leader ships `acp` default with a `stream-json` fallback and a first-run picker). Our `stream-json` path is defensible technically, but on a comparison table it reads as a custom RPC. Adding an ACP engine removes the single easiest reason to pick a competitor, while keeping the `stream-json` engine that already powers delegation.

## Current state

- `ProviderDriverProfile` (`extensions/lib/provider-driver.ts:56–73`) keys one persistent child on dir, model, effort, permissions, bridge dir/tools, image root, settings JSON, and lean home/agent. `profileKey()` (`:215`) turns it into a string; any change recycles the child.
- `AgyProviderDriver` (`:219`) exposes `turn()`, `continueTurn()`, `cancel()`, snapshot/stats, and parks bridged Pi tool calls as `DriverPark` (`:111`) while agy waits on the MCP HTTP response.
- `provider.ts` owns the `ProviderTurnRunner` contract (`:194–202`): `run` → first phase end (`done` or `parked`), `resume` delivers Pi tool results, `cancel` abandons. `getProviderRunner` (`:232`) builds one runner per Pi session + dir and passes the profile at `:383–388`.
- Config parses `providerBridge`, `providerLean`, `skipPermissions` in `extensions/lib/config.ts` (`:147–169`); no engine field exists.
- `/agy` subcommands are dispatched in `extensions/commands.ts:89–97` (`sessions`, `doctor`, `setup`, `usage`/`quota`, `bridge`, `lean`).
- `relay-auth.ts` already demonstrates the initialize handshake: `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1,"clientCapabilities":{}}}` and reads `authMethods` from the result (`:265`). It does not open sessions or send prompts.
- Local CLI: `agy acp --help` lists `--add-dir`, `--agent`, `--dangerously-skip-permissions`, and app-data/log flags, so flags already used by the stream-json profile exist on the ACP entrypoint.
- Prior art in the sibling workspace: `../pi-vibe-acp/extensions/lib/acp-client.ts` already implements an ACP JSON-RPC client over `@juanbenjumea/pi-agent-runtime` (`startAgentProcess` + `readFrames`) and covers `session/prompt`, `session/load`, and `agent_message_chunk`; `../pi-agy` itself pins runtime `0.2.0`. Reuse that client's shape (or extract the shared parts) instead of writing a new transport from scratch. Note the sibling's runtime is `0.3.0`, while pi-agy pins `0.2.0` — bump deliberately.

## Scope

**May write:** `extensions/lib/provider-acp.ts` (or `extensions/lib/acp/*`), `extensions/lib/provider-driver.ts` (type widening only if needed), `extensions/lib/provider.ts`, `extensions/lib/config.ts`, `extensions/commands.ts`, `extensions/lib/provider-models.ts` if model/effort selection needs a mapping, `tests/**`, `tests/fixtures/agy-acp-corpus/**`, `README.md`, `CHANGELOG.md`, this plan.
**May run:** `agy acp` probes against the signed-in local CLI, all `npm run` gates, and focused test scripts.
**Out of scope:** delegation path (stays `stream-json`), OAuth client changes, storing Google tokens, changing bridge HTTP semantics, publishing.

## Step 0 — Probe and capture the ACP surface (blocking) — DONE 2026-12-22

**Outcome (agy 1.6.1):** `tests/acp-probe.ts` + `tests/fixtures/agy-acp-corpus/` now cover items 1–8: initialize capabilities (`mcpCapabilities.http: true`, `sessionCapabilities` resume/close/load/list/additionalDirectories/fork, prompt image/audio/embeddedContext), `session/new` models/modes/configOptions, `session/set_config_option` for model + `thought_level`, exact token usage in both prompt result and `usage_update._meta.antigravity.turnUsage` (plus context `used`/`size`), `session/load` resume with history intact, `session/request_permission` shape (`run_command`, options `allow`/`allow_once` + `deny`/`reject_once`), and `session/cancel` resolving with `stopReason: "cancelled"` while the process stays alive.

**Also verified (same day, probe modes `mcp`, `permissions`, `deny-settings`):**

- **Bridge attach works over ACP.** `session/new` accepts `mcpServers: [{ name: "pi-agy-tools", type: "http", url, headers: [{ name: "x-pi-agy-token", value }] }]`; agy listed the bridge catalog immediately (`toolsListed` → 1, `toolCount` 5) with no `--add-dir`/`mcp_config.json`. The driver no longer needs the bridge config dir in `--add-dir` on ACP; keep the stable image dir though.
- **Permissions cannot be the no-native-write barrier.** In `default` mode only `run_command` emits `session/request_permission` (deny → tool call `failed`, empty text, `end_turn`); `write_file` ran with no request. `accept-edits` still asks for commands; `--dangerously-skip-permissions` asks for nothing.
- **Deny rules work via a staged private `--gemini-dir`.** Merging the user's `permissions` block with `command(*)`/`write_file(*)` into `antigravity-cli/settings.json` of a temp gemini dir (auth symlinked, never copied) makes both native tools fail with `Matches user-configured deny rule.` and **no** permission request. ACP has no `--settings` flag; this staged home is the equivalent. This is the design the driver must use to keep the existing bridged-turn deny policy.
- **Cancel stays in-process.** `session/cancel` resolves the prompt with `cancelled`; do not kill/recycle the child on cancel.
- **Mode/config mapping.** Modes are `default`/`accept-edits`/`auto`/`plan`; model family and `thought_level` are separate `configOptions` (`session/set_config_option`, `type: "id"`). The session's `models.availableModels` holds the effort-qualified ids; the catalog still comes from `agy models`.

### Probe steps (for reference)

Write `tests/acp-probe.ts` (or reuse `tests/agy-corpus.ts` capture style) that spawns `agy acp` with the same stable per-workspace `--add-dir` paths as the provider (`$TMPDIR/pi-agy-images/<sha16>`, bridge config dir) and records raw frames for:

1. `initialize` request/response (protocolVersion accepted, `authMethods`, `agentCapabilities`).
2. `session/new` params (`cwd`, `mcpServers`, additional dirs) and response (`sessionId`, modes/models if advertised). Confirm whether agy accepts an HTTP MCP server (the loopback bridge) or only stdio, and which `mcpServers` shape it expects.
3. `session/load` (or equivalent resume) for a known session id; confirm conversation ids are distinct from `stream-json` conversation ids.
4. Model and effort selection: method name, parameter shape, when it can be called (before/after `session/new`), and whether it accepts the same slugs as `agy models` / `--model` / `--effort`.
5. `session/prompt` with text and with an image content block; capture `session/update` variants (`agent_message_chunk`, `agent_thought_chunk`, `tool_call`, `tool_call_update`), final `stopReason`, and exact token usage location.
6. `session/request_permission` from the server: what triggers it, response shape, and how `--dangerously-skip-permissions` and our deny rules (`buildProviderPermissionSettings`) map to ACP permission modes. A denied native shell/write call must still be observable so `nativeDenials` / warnings keep working.
7. `session/cancel` and its terminal notification; confirm mid-turn abort semantics (the stream-json driver kills the child because a turn cannot be cancelled reliably headless — check whether ACP can do better).
8. Auth-required behavior (signed-out error shape) and stderr diagnostics, so `isAgyAuthFailure` and stderr tailing keep working.
9. Whether agy lists the bridge's MCP catalog (`tools/list`) on an ACP session, since `/agy doctor` and `/agy bridge` already report attachment.

**STOP conditions:** if `session/new` cannot attach an HTTP MCP server, stop and write the finding into the plan before designing around stdio; if ACP exposes no exact token usage, stop and record what is available before committing to the engine; if the model surface exposed over ACP is a strict subset of `agy models`, stop and record the gap.

Record the captures under `tests/fixtures/agy-acp-corpus/` with the CLI version in the README there, mirroring `tests/fixtures/agy-corpus/`.

## Step 1 — Decide transport dependency — DONE

**Decision (user-directed):** the ACP client lives in the shared runtime, not in pi-agy. `pi-agent-runtime` 0.4.0 publishes the `@juanbenjumea/pi-agent-runtime/acp` subpath (`AcpClient`, protocol types, permission/deferred-client-tool handling, timeouts, abort-with-cancel), built on the runtime's own `startAgentProcess`/`readFrames`. It was published to npm `next` on 2026-12-22 (integrity verified) and pi-agy pins `0.4.0`. `pi-vibe-acp` can adopt the same subpath in its own follow-up; its local copy is untouched by this plan. No `@agentclientprotocol/sdk` dependency was added.

## Step 2 — Implement `AcpProviderDriver` — LIVE (opt-in)

`extensions/lib/provider-acp.ts` implements the driver on the runtime's `AcpClient` (`session/new`/`session/load` sent with `mcpServers`, `session/set_config_option` model + thought level, exact usage → `NormalizedProviderUsage` + cumulative snapshot, `session/cancel` abort path, parked Pi tool calls through the existing bridge, staged deny `--gemini-dir`, native-denial capture). `tests/acp-driver.test.ts` covers it with a fake `agy acp`; live checks against agy 1.6.1 passed for text/resume with exact usage and for a real bridged-tool park + resume (`probe_tool`, bridge `toolsListed: 1`, no native denials). `providerEngine` config + `/agy engine acp|stream-json|status` (default `stream-json`) are wired. Lean mode is rejected on ACP with a clear message. Remaining before flipping the default: live cancel/timeout check, image prompt check, and a recorded corpus replay in `tests/corpus.test.ts`.

New module implementing the same methods `provider.ts` calls on `AgyProviderDriver`: `turn`, `continueTurn`, `cancel`, snapshot/stats/recycle reasons, idle reap, `close`. Reuse the existing pieces rather than fork them:

- Spawn with `spawn("agy", ["acp", ...])` + `getSpawn()`/`killProcessTree`, `attachAgentStdio`-style line framing, and the same profile key inputs (`--add-dir` for bridge dir and image root, `--agent` for lean, `--dangerously-skip-permissions` when skipping, session settings/deny rules translated to the ACP permission surface the probe found).
- Subscription events → `onText`, `onThinking`, `onActivity`, `activity[]`, `subagents` summary if ACP emits them.
- Parked bridged tool calls keep working through the existing loopback MCP bridge: the bridge handler still parks and holds the HTTP response until `continueTurn` delivers `ProviderToolDelivery[]`. Do not change `provider-mcp.ts` behavior; the ACP driver only has to keep the child and the pending MCP response alive across the park.
- Model errors, QUOTA rejection classification, auth failure detection, warning collection, and text cap parity with `AgyProviderDriver`.
- Conversation/state scoping: engine in the profile key and in the session store key so switching engines never resumes a conversation under the wrong transport.

## Step 3 — Engine selection and UI

- Add `providerEngine?: "acp" | "stream-json"` to config parsing (`config.ts`) with the same validation posture as `providerLean`; add `/agy engine acp|stream-json|status` to `commands.ts` help and dispatch; include the engine in the provider footer/doctor output.
- First-run behavior: a one-time picker on a fresh install is optional (esteban does this). Minimum required: default stays `stream-json` until the parity gate passes, so no existing session changes transport silently; after parity, flip the default to `acp` in a separate release (`CHANGELOG.md` note that conversations are engine-scoped).
- Add `engine` to `AgyProviderStreamDeps` / request plumbing only where `provider.ts` chooses the driver; keep the `ProviderTurnRunner` contract unchanged so stream tests and delegation are untouched.

## Step 4 — Tests and parity gate

- Replay each captured corpus transcript through the ACP parser/client (no live CLI): text streaming, thinking, tool activity, park + resume, usage delta, abort/cancel, auth failure, quota rejection, malformed frames.
- Unit tests for engine config parsing and `/agy engine` dispatch.
- Live contract test (`tests/live-acp.ts` or extend `tests/live-provider.ts`): one turn with text, one with a bridged Pi tool park/resume, one resume via `session/load`, one cancellation, asserting the same invariants as the stream-json live test.
- Extend `tests/pack-consumer.ts` if new files affect the tarball.
- Run `npm run gate` and `npm run gate:portable`; both must pass.

**Parity gate for flipping the default:** live text turn, bridged tool park/resume, transcript resume, exact usage row, cancellation, deny-rule refusal visible, and `/agy doctor` attachment report all pass on `acp` with `agy` 1.6.1. Anything short of that keeps `stream-json` default and ships `acp` as opt-in.

## Step 5 — Docs

Update `README.md` only after the engine exists and passes its gate: add "Two engines (`acp` default, `stream-json` fallback)" with a `docs/ENGINES.md`-style comparison, and update the package description if ACP becomes the default. Until then, do not claim ACP support.

## Verification

| Purpose | Command | Expected |
|---|---|---|
| Typecheck | `npm run typecheck` | exit 0 |
| Full suite | `npm test` | all pass |
| Portable gate | `npm run gate:portable` | exit 0 |
| Full gate | `npm run gate` | exit 0 |
| Tarball | `npm run test:pack-consumer` | pass |
| Live ACP | `node --import ./tests/resolve-hook.mjs tests/live-acp.ts` | passes on agy 1.6.1 |

## Done when

- `agy acp` is a selectable provider engine, default only after the parity gate passes.
- A recorded ACP corpus and replayed tests exist under `tests/fixtures/agy-acp-corpus/`.
- Stream-json provider behavior and all existing gates are unchanged.
- README states the engine story accurately; package description claims ACP only when ACP is default.
