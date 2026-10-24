# Coalesce — System Architecture (interactive)

Companion to [`architecture.html`](architecture.html) — open the HTML in a browser and click through the flows.
Roles: **User/UI** (mint) · **Daemon** (sky) · **Agent CLI** (magenta) · **External API** (amber) · **Datastore** (violet).

## Components

| Node | Role | Tech | Notes |
|---|---|---|---|
| Operator | user | human | chats with the agent through the desktop UI |
| Coalesce Desktop | user | Tauri v2 · React 19 | wizard, session tabs + tiling, composer, console drawer (`:1420` dev) |
| Coalesce Daemon | orch | Bun · IPC `:8787` | HTTP + WS routes, agent CLI dispatch, Pterodactyl client, MCP server, JWT vault |
| Agent CLI | compute | OpenCode · Goose · Claude Code · Codex · Crush | executes turns with **its own** LLM keys + tool loop |
| Credential Vault | datastore | DPAPI (CurrentUser) · HS256 JWT | `%APPDATA%\coalesce\creds\*.bin` — secrets never plaintext at rest |
| Pterodactyl Panel | external | client API (`ptlc_`) + application API (`ptla_`) | servers, files, power, backups, schedules |
| SQLite Store | datastore | bun:sqlite · WAL | sessions, messages, access points, settings |

## Flows

1. **First Boot** — daemon boots with zero env: WAL schema init → DPAPI-bootstrapped JWT secret → UI health poll → mandatory onboarding wizard (re-appears until a panel access point exists).
2. **Panel Onboarding** — operator enters endpoint + `ptlc_` (+ optional `ptla_`) → daemon wraps keys as 5-year JWTs into DPAPI files → lists servers via client (+ application) API → auto-imports every server and saves the panel as an access point (multiple panels supported).
3. **Session Turn** — composer dispatch → daemon unwraps the panel key (JWT verify → DPAPI) → headless run through the selected agent CLI (`opencode run` / `claude -p` / `goose run --text`, model pinned via `--model`) → stdout reply persisted to SQLite → mirrored into the transcript. 128k context ceiling.
4. **Agent Tool Call (MCP)** — the agent reaches Pterodactyl through the coalesce MCP bridge (stdio, 53 tools): `tools/call power_signal` → key unwrap → `POST /api/client/servers/:uuid/power` (`signal` key) → tool result back into the agent loop. Destructive tools gated.

## Interaction

- Click a flow tab (or keys `1`–`4`), step with `←`/`→`, `Space` to play.
- Click any node to jump to its first appearance; drag to re-layout.
- `F` fullscreen. Side panel shows per-step payloads + chips.
