---
name: coalesce-architecture
description: Technical architecture, data flow, and development guidelines for Coalesce.
---

# Coalesce System Architecture

Technical reference for agentic models working on Coalesce.

## Workspace Structure

```text
coalesce/
├── .agents/                    # Agentic rules, skills, and tools
│   ├── rules/coalesce-core.md  # Workspace rules
│   └── skills/                 # Canonical skills
├── apps/
│   ├── desktop/                # Tauri v2 + React 19 + TypeScript
│   └── daemon/                 # Bun + TypeScript agent engine
├── shared/                     # Shared TypeScript types & data contracts
└── public/images/              # Public assets and branding
```

## Platforms

- **Windows x64** is the supported platform (NSIS `.exe` + WiX `.msi`; the MSI installs per-machine under Program Files).
- **macOS arm64** is experimental: ad-hoc signed, non-notarized `.dmg`. The macOS lifecycle module has no process-tree ownership and no port reclaim, `mcp/register.ts` writes goose config to the Windows path, and the `build:daemon`/`build:mcp` package scripts are Windows-only (`scripts/installer.ts` handles both platforms).

## System Components

1. **Desktop Client (`apps/desktop`):**
   - Tauri v2 + React 19 + Vite + TypeScript (`src/App.tsx`, `src/main.tsx`).
   - Tauri commands: `ping`, `get_ipc_token`, `set_secret`/`get_secret` (keyring; unused by the frontend).
   - Tray icon, window close = app exit, installer pipeline (`scripts/installer.ts`, `scripts/update.ts`).
   - Spawns and **supervises** the daemon sidecar with `COALESCE_IPC_TOKEN` + `COALESCE_PARENT_PID`: unexpected exits restart with 1–30s backoff and the same token; graceful shutdown via `POST /shutdown` (2s deadline, kill fallback).
   - Startup splash polls `/health` then the panel list (`src/lib/startup.ts`).

2. **Rust Shell (`apps/desktop/src-tauri`):** ~800L thin native layer (`lib.rs`, `daemon_job.rs` Windows, `daemon_job_macos.rs` macOS stub, `main.rs`).
   - `src/lib.rs` — Tauri builder, tray, daemon spawn + supervisor (bundled `coalesce-daemon[.exe]`, dev falls back to `bun run`), pipe drain threads into the log, shutdown gate. `tauri-plugin-log` runs in every build: 5 MB rotating file in the OS log dir.
   - `src/daemon_job.rs` — Windows Job Object (`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`) process-tree ownership; IPC port reclaim via `GetExtendedTcpTable` (kills only stale `coalesce-daemon.exe` listeners, fail-open).
   - Cargo: `tauri 2` (tray-icon), `keyring`, `uuid`, `tauri-plugin-log`, `serde`. Rust unit tests run in CI (`cargo test`).
   - Sidecars built via `bun build --compile`: `coalesce-daemon`, `coalesce-mcp` (by `scripts/installer.ts`).

3. **Daemon Engine (`apps/daemon`):** Bun + TypeScript, IPC on loopback `127.0.0.1:8787` (`COALESCE_IPC_PORT` override), HTTP + WS routes, authenticated with an opaque per-run bearer token (not a JWT).
   - `src/agent/` — native tool loop, policy, exact-call approvals (`approval.ts`), CLI boundary (`boundary.ts`), detect/warmup, headless agent CLI dispatch. Only `goose` and `opencode` are verified and runnable; `claude`, `codex`, `antigravity` (`agy`), and `crush` are detected but disabled. 128k context ceiling.
   - Destructive native tools need a live run (`ctx.runId`) plus a one-use exact approval (DB or interactive). There is no blanket allow flag; headless `--task` runs are read-only.
   - CLI boundary: opencode gets `OPENCODE_PERMISSION` deny rules; goose runs `--no-profile --with-extension coalesce:<mcp exe>` (spaced paths use the Windows 8.3 alias). If a verified CLI's gate cannot be built, the turn is refused with 503, never run ungated.
   - `src/api/` — Pterodactyl client API (`ptlc_`) + optional application API (`ptla_`), console WebSocket.
   - `src/mcp/` — stdio MCP server `coalesce-pterodactyl`: 49 tools, 28 destructive ones guarded by per-turn tokens and operator approval.
   - `src/security/` — `jose` HS256 JWT **signing** (not encryption) wrapping secrets stored as DPAPI (CurrentUser) files (`%APPDATA%\coalesce\creds\*.bin`) on Windows, or the login Keychain (`Bun.secrets`) on macOS; 5y wrapped panel keys.
   - `src/db/` — `bun:sqlite` WAL store at `%APPDATA%\coalesce\coalesce.db` or `~/Library/Application Support/Coalesce/coalesce.db` (`COALESCE_DB_PATH` override).
   - `src/watchdog.ts` — parent-PID poll: daemon self-terminates if desktop dies. `src/index.ts` logs unhandled rejections and exits non-zero on uncaught exceptions so the supervisor restarts it.

4. **Database tables:** `servers`, `server_memories`, `execution_logs`, `chat_sessions`, `chat_runs`, `chat_messages`, `server_workspaces`, `tool_approvals`, `ptero_access_points`, `app_settings`.
   - Deleting a server or chat removes DB rows and purges mirrored backend sessions; workspace/chat folders and stored credentials are not deleted yet.

5. **Shared Contracts (`shared/src`):** TypeScript types — `ServerProfile`, `ServerMemory`, `ChatSession`/`ChatMessage`, `ServerWorkspace`, `PteroAccessPoint`, `AgentTask`, `ProviderStatus`, `AgentCliInfo`, `AgentModelsResponse`.

## Development Notes

- Tests: `npm test` (daemon + desktop, `bun test ./test`). Test files must live under each app's `test/` directory.
- On Windows the agent sandbox blocks Bun directory reads, git working-tree commands, and cargo's build lock; run those outside the sandbox.
