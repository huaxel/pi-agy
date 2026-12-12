# @juanbenjumea/pi-agy

Use Google's Antigravity models inside Pi via the official `agy` CLI — no API key, no separate login.

```bash
pi install npm:@juanbenjumea/pi-agy
```

Requires Pi on Node.js >= 22.19.0 and an installed, signed-in `agy` CLI.

## Setup

```bash
pi install npm:@juanbenjumea/pi-agy
# if agy isn't installed yet:
curl -fsSL https://antigravity.google/cli/install.sh | bash   # Windows: irm https://antigravity.google/cli/install.ps1 | iex
```

Run `agy` once to sign in (or run `/agy setup` / `/login antigravity` inside Pi), then pick `antigravity/*` in `/model`.

## Why this approach

| | Auth | Calls Google | Models |
|---|---|---|---|
| **pi-agy** | `agy`, untouched | official `agy` binary (`stream-json`) | `agy models` |
| `pi-antigravity` & forks | own OAuth in `auth.json` | package directly (`cloudcode-pa.googleapis.com`) | Cloud Code Assist API |
| *ref:* T3 Code (not Pi) | Antigravity runtime | official `agy` binary (`agy acp`) | CLI ACP handshake |

This package never holds a Google token or talks to Google's APIs — it only drives the `agy` binary. It is not affiliated with or endorsed by Google; whether third-party harnesses may drive `agy` is Google's call, so use an account you're comfortable taking that risk on.

> Don't install `@estebanforge/pi-antigravity-bridge` alongside this package — both register `antigravity/*` and `/agy`.

## Usage

### Native models (`/model`)

Pick any `antigravity/*` model directly in Pi:

- **Live catalog & effort tiers** — discovered from `agy models` (multi-tier families collapse into one entry with a thinking toggle).
- **Per-session continuity** — warm `agy` process per Pi session and directory, with image attachments and transcript-anchored resume across restarts.
- **Pi tool bridge (on by default)** — exposes Pi's active tools over a local token-authenticated MCP bridge and denies `agy`'s own shell and write tools so mutations go through Pi's approvals and diffs. Reads and global `agy` MCP servers are not sandboxed. Opt out with `/agy bridge off`.

### Delegation (`/agy` and `agy_execute`)

Hand off self-contained tasks in `plan`, `accept-edits`, or `sandbox` mode:

```text
/agy plan flash investigate the failing tests
/agy continue fix the remaining issues
/agy sessions | agents | usage | quota | doctor
/agy bridge on|off|status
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
- `providerLean` — experimental, default `false`; minimal `agy` agent using only the Pi bridge (`/agy lean on|off`).

## Development

Uses `@juanbenjumea/pi-agent-runtime` (Pi supplies peer packages).

```bash
npm run gate           # typecheck + full test suite + tarball check + bridge contracts
npm run gate:portable  # portable CI subset (macOS/Windows)
npm test               # full suite including replayed agy protocol corpus
```

See [tests/fixtures/agy-corpus/README.md](tests/fixtures/agy-corpus/README.md) for protocol corpus updates.

## License

MIT
