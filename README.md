# pi-agy

**Run Gemini (Neon, Helium, Carbon, Hydrogen) and Claude models in Pi through Google's official Antigravity CLI (`agy`) — no API key, no token ever leaves `agy`.**

[![npm version](https://img.shields.io/npm/v/@juanbenjumea/pi-agy)](https://www.npmjs.com/package/@juanbenjumea/pi-agy)
[![npm downloads](https://img.shields.io/npm/dm/@juanbenjumea/pi-agy)](https://www.npmjs.com/package/@juanbenjumea/pi-agy)

```bash
pi install npm:@juanbenjumea/pi-agy
```

Requires Pi on Node.js >= 22.19.0 and an installed, signed-in `agy` CLI.

![pi-agy models in Pi's /model picker](https://raw.githubusercontent.com/huaxel/pi-agy/main/assets/model-picker.png)

## Quick start

1. Install the package:

   ```bash
   pi install npm:@juanbenjumea/pi-agy
   ```

2. If `agy` isn't installed yet:

   ```bash
   curl -fsSL https://antigravity.google/cli/install.sh | bash   # Windows: irm https://antigravity.google/cli/install.ps1 | iex
   ```

3. Sign in by running `agy` once, or use `/agy setup` / `/login antigravity` inside Pi.

4. Pick any `antigravity/*` model in `/model`.

## Models

Models come live from `agy models`, so new ones appear without a package update. Examples from `agy` 1.6.1:

- **Gemini 4 Neon, Carbon, Helium, Hydrogen** — low / medium / high / xhigh thinking tiers
- **Gemini Pro Orchestrator** (Neon, Carbon)
- **Claude Opus 5.5, Claude Sonnet 5.5** — low / medium / high thinking tiers

Multi-tier families collapse into one `/model` entry with a thinking toggle. Whatever your installed `agy models` reports is the source of truth.

## What you get

- **Every `agy` model in `/model`** — the catalog comes from `agy models`; multi-tier families collapse into one entry with a thinking toggle.
- **Session continuity** — a warm `agy` process per Pi session and directory, transcript-anchored resume across restarts, and image attachments.
- **Your tools, your approvals** — Pi's active tools are exposed to agy over a local, token-authenticated MCP bridge. agy's own shell and write tools are denied, so mutations go through Pi's approvals and diffs. Reads and global `agy` MCP servers are not sandboxed. Opt out with `/agy bridge off`.
- **Delegation, foreground or background** — `/agy` and the `agy_execute` tool run self-contained tasks in `plan`, `accept-edits`, or `sandbox` mode. Use `background=true` with `agy_tasks` for long runs, `continue` / `conversation_id` to resume, and `json_schema` to get a validated `structured_output` alongside the reply.
- **Quota awareness** — `/agy usage`, `/agy quota`, and `/agy doctor` show account limits and bridge health before a turn fails; `quotaBalancing` can steer the default model toward the cooler quota group.
- **Guardrails on write runs** — `accept-edits` delegation shows pre-run git dirt and the repository's detected verification command (and the file that defines it) before asking for approval, then attributes changed files against that baseline.

## What pi-agy does that others don't

Based on the other `agy` bridges' published READMEs (Dec 2026):

| Capability | pi-agy | Other agy bridges |
| --- | --- | --- |
| **Schema-validated delegation** | `agy_execute(json_schema=...)` returns a validated `structured_output` separate from the reply text | text-only delegation |
| **Write-run guardrails** | `accept-edits` shows pre-run git dirt and the repo's verify command (with its defining file) before approval, then attributes changes against the baseline | approval prompt only, if any |
| **Quota-aware default routing** | `quotaBalancing` picks the default model from recent usage balance; `defaultModelCommand` lets a script choose | fixed default alias |
| **Prompt-cache discipline** | Stable per-workspace bridge and image paths, canonical tool ordering, a warm child sized to the cache window, and cache-hit rate in `/agy` | session reuse; cache behavior not reported |

## Related packages

Same workspace, same subprocess runtime:

- [`@juanbenjumea/pi-agent-runtime`](https://github.com/huaxel/pi-agent-runtime) — the process lifecycle and framing layer under pi-agy, pi-vibe-acp, and pi-claude-code.
- [`@juanbenjumea/pi-vibe-acp`](https://github.com/huaxel/pi-vibe-acp) — Mistral Vibe models in Pi over ACP.
- [`pi-claude-code`](https://github.com/huaxel/pi-claude-code) — Claude Pro/Max subscriptions through Claude Code in Pi.

## Account safety

This package never holds a Google token and never calls Google's APIs:

- It does not ship an OAuth client and never writes to `auth.json`.
- Every model turn is the `agy` child process of your installed, signed-in CLI.
- Sign-in is relayed from `agy`'s own login flow (`/login antigravity`, `/agy setup`).

Install only one Antigravity provider at a time — another package that registers `antigravity/*` or `/agy` will collide with this one. This package is not affiliated with or endorsed by Google.

## Usage

### Native models (`/model`)

Pick any `antigravity/*` model directly in Pi:

- **Live catalog & effort tiers** — discovered from `agy models` (multi-tier families collapse into one entry with a thinking toggle).
- **Per-session continuity** — warm `agy` process per Pi session and directory, with image attachments and transcript-anchored resume across restarts.
- **Pi tool bridge (on by default)** — exposes Pi's active tools over a local token-authenticated MCP bridge and denies `agy`'s own shell and write tools so mutations go through Pi's approvals and diffs. Reads and global `agy` MCP servers are not sandboxed. Opt out with `/agy bridge off`.

### Provider engine (`/agy engine`)

Two transports drive `agy` for provider turns; switch with `/agy engine acp` or `/agy engine stream-json` (the next turn uses it, and conversations are engine-scoped):

- **stream-json** (default) — the persistent `agy --input-format stream-json` child, including experimental `/agy lean` mode.
- **acp** — `agy acp` over the Agent Client Protocol through the shared `@juanbenjumea/pi-agent-runtime/acp` client: exact per-turn usage, `session/load` resume, in-process `session/cancel`, and the Pi tool bridge attached through `session/new` `mcpServers`. Native shell and write tools stay denied through a staged private `--gemini-dir` settings document that shares `agy`'s own auth by symlink and never copies credentials. Lean mode requires stream-json.

### Delegation (`/agy` and `agy_execute`)

Hand off self-contained tasks in `plan`, `accept-edits`, or `sandbox` mode:

```text
/agy plan flash investigate the failing tests
/agy continue fix the remaining issues
/agy sessions | agents | usage | quota | doctor
/agy bridge on|off|status
/agy engine acp|stream-json|status
/agy lean on|off|status
```

From a Pi session, `agy_execute` supports `model`, `agent`, `continue` / `conversation_id`, `background=true` (managed per session via `agy_tasks`), `json_schema`, and `context=summary|recent`.

## Configuration

Optional: `$PI_CODING_AGENT_DIR/agy-config.json` (default `~/.pi/agent/agy-config.json`).

```json
{
  "defaultModel": "flash-medium",
  "skipPermissions": true,
  "providerBridge": true
}
```

- `defaultModel` / `defaultModelCommand` / `quotaBalancing` — delegated model default (resolved in that order).
- `skipPermissions` — default `true` for `accept-edits`; `false` denies `agy`'s native shell and write tools.
- `providerBridge` — default `true`; `false` runs `agy` plain on provider turns.
- `providerEngine` — `"stream-json"` (default) or `"acp"`; provider transport (`/agy engine`).
- `providerLean` — experimental, default `false`; minimal `agy` agent using only the Pi bridge (`/agy lean on|off`; stream-json only).

## Development

Uses [`@juanbenjumea/pi-agent-runtime`](https://github.com/huaxel/pi-agent-runtime) (Pi supplies peer packages).

```bash
npm run gate           # typecheck + full test suite + tarball check + bridge contracts
npm run gate:portable  # portable CI subset (macOS/Windows)
npm test               # full suite including replayed agy protocol corpus
npm run check:release-notes  # keep release notes around 2-3 rows (~200 words)
```

Enable the tracked pre-push hook once per clone with `git config core.hooksPath .githooks`.

See [tests/fixtures/agy-corpus/README.md](tests/fixtures/agy-corpus/README.md) for protocol corpus updates.

## License

MIT
