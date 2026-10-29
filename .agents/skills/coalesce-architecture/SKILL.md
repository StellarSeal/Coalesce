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

## System Components

1. **Desktop Client (`apps/desktop`):**
   - Tauri v2 + React 19 + Vite + TypeScript (`src/App.tsx`, `src/main.tsx`).
   - Tauri commands: `ping`, `get_ipc_token`, `set_secret`/`get_secret` (keyring → Windows Credential Manager).
   - Tray icon, window close = app exit, NSIS/WiX installer pipeline (`scripts/installer.ts`, `scripts/update.ts`).
   - Spawns daemon sidecar with `COALESCE_IPC_TOKEN` env + `COALESCE_PARENT_PID`; graceful shutdown via `POST /shutdown` (2s deadline, kill fallback).

2. **Rust Shell (`apps/desktop/src-tauri`):** ~710L thin native layer (`lib.rs` 367, `daemon_job.rs` 337, `main.rs` 6).
   - `src/lib.rs` — Tauri builder, tray, sidecar spawn (bundled `coalesce-daemon.exe`, dev falls back to `bun run`), pipe drain threads, shutdown gate.
   - `src/daemon_job.rs` — Windows Job Object (`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`) process-tree ownership; IPC port reclaim via `GetExtendedTcpTable` (kills only stale `coalesce-daemon.exe` listeners, fail-open).
   - Cargo: `tauri 2` (tray-icon), `keyring` (windows-native), `uuid`, `tauri-plugin-log`, `serde`.
   - Sidecars built via `bun build --compile`: `coalesce-daemon.exe`, `coalesce-mcp.exe` (scripts `build:daemon`/`build:mcp` in `apps/desktop/package.json`).

3. **Daemon Engine (`apps/daemon`):** Bun + TypeScript, IPC on loopback `:8787` (`COALESCE_IPC_PORT` override), HTTP + WS routes, JWT-authed.
   - `src/agent/` — headless agent CLI dispatch (`opencode`, `claude`, `codex`, `crush`, `goose`; NDJSON stream-json), loop/policy/approval/provider/tools/detect/warmup, 128k context ceiling.
   - `src/api/` — Pterodactyl client API (`ptlc_`) + application API (`ptla_`), console WebSocket.
   - `src/mcp/` — stdio MCP bridge `coalesce-pterodactyl`, ~53 tools, destructive tools gated.
   - `src/security/` — `jose` HS256 JWT **signing** (not encryption); DPAPI (CurrentUser) encrypted secret files (`%APPDATA%\coalesce\creds\*.bin`); 5y wrapped panel keys.
   - `src/db/` — `bun:sqlite` WAL store at `%APPDATA%\coalesce\coalesce.db` (`COALESCE_DB_PATH` override).
   - `src/watchdog.ts` — parent-PID poll: daemon self-terminates if desktop dies.

4. **Database tables:** `servers`, `server_memories`, `execution_logs`, `chat_sessions`, `chat_runs`, `chat_messages`, `server_workspaces`, `tool_approvals`, `ptero_access_points`, `app_settings`.

5. **Shared Contracts (`shared/src`):** TypeScript types — `ServerProfile`, `ServerMemory`, `ChatSession`/`ChatMessage`, `ServerWorkspace`, `PteroAccessPoint`, `AgentTask`, `ProviderStatus`, `AgentCliInfo`, `AgentModelsResponse`.
