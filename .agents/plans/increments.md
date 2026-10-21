# Coalesce — Staged Development Increments

Orchestrator plan. Each increment: scope → files → verify → gate. Verify = smallest meaningful typecheck/test. No increment merges without its verify passing.

## Stage 0 — Scaffold (DONE, commit aa0298d / 306d16e)
- Monorepo workspaces, daemon stubs (db/api/security/agent), desktop React shell, shared types, agent ground rules.

## Increment 1 — Daemon Core Hardening (`apps/daemon`)
Scope:
- Config loader: env-based (`COALESCE_JWT_SECRET`, `COALESCE_PANEL_URL`, `COALESCE_SERVER_UUID`), validated at boot.
- Credential bridge: resolve Pterodactyl client keys from Windows Credential Manager via `credentials_ref`; no plaintext tokens in db/config.
- Structured logging (level + JSON lines to stdout).
- HTTP IPC server (`Bun.serve`) + WebSocket upgrade: routes for desktop (task dispatch, status, log tail).
- Graceful shutdown (SIGINT/SIGTERM + cleanup).

Files: `src/config.ts`, `src/security/credentials.ts`, `src/log.ts`, `src/ipc/server.ts`, `src/index.ts`.
Verify: `cd apps/daemon && node ../../node_modules/typescript/bin/tsc --noEmit` + boot smoke (`bun src/index.ts` exits clean).
Depends: none. Blocks: 2, 3, 4.

## Increment 2 — Pterodactyl Integration (`apps/daemon/src/api`)
Scope:
- Complete client: console WebSocket (auth event → stream → input), resource usage endpoint, file upload/download.
- Server profile CRUD against `servers` table.
- Live log capture: ring buffer + persisted tail per server.

Files: `src/api/pterodactyl.ts`, `src/api/console-ws.ts`, `src/api/resources.ts`, `src/db/queries.ts`.
Verify: typecheck + manual run against real panel (operator-provided key).
Depends: 1 (config + credentials).

## Increment 3 — Agent Loop (`apps/daemon/src/agent`)
Scope:
- LLM provider abstraction + tool registry (SDK choice per research brief).
- Tools: `read_logs`, `read_file`, `write_file`, `send_command`, `power`, `memory_write`, `exec_log`.
- Task pipeline: context retrieval (SQLite memories) → reasoning/tool loop → action → verification (post-patch log check) → memory ingest + `execution_logs` write.
- Guardrail: destructive ops (`power`, `write_file`) require explicit confirmation flag in task payload.

Files: `src/agent/loop.ts`, `src/agent/tools.ts`, `src/agent/provider.ts`, `src/agent/index.ts`.
Verify: typecheck + dry-run task against mock panel client (no live server).
Depends: 2.

## Increment 4 — Desktop Tauri Shell (`apps/desktop`) (DONE, commit 6e3166b)
Scope:
- `src-tauri` scaffold into existing Vite project (Tauri v2 CLI, bundle, capabilities, icons).
- Tray icon + Show/Quit menu + toggle on tray click + window hide on close.
- Child process lifecycle (spawns Bun daemon from setup, reaps child on exit).
- Windows Credential Manager integration (`keyring` crate: `get_secret`, `set_secret` commands).
- Desktop↔daemon IPC client (`apps/desktop/src/lib/ipc.ts`): full typed bridge covering server profiles, sessions, messages, compact, workspace docs/setup, task dispatch, log/agent WebSockets.

Files: `apps/desktop/src-tauri/**`, `apps/desktop/src/lib/ipc.ts`, `apps/desktop/tsconfig.json`.
Verify: `cd apps/desktop && node ../../node_modules/typescript/bin/tsc --noEmit` (exit 0). `cargo tauri build` ready when Rust/Cargo toolchain is installed.

## Increment 5 — Packaging & CI
Scope:
- Tauri bundler config (NSIS/MSI), version stamping from root `package.json`.
- GitHub Actions: typecheck matrix (desktop/daemon) + tauri build artifact.
- Release tags off `main`.

Files: `.github/workflows/ci.yml`, `src-tauri/tauri.conf.json`.
Verify: CI green on PR.
Depends: 4.

## Cross-increment rules
- All agent artifacts (research briefs, scratch) live under `.agents/` — see `AGENTS.md`.
- Commits: `<type>(<scope>): <desc>`, scope from {daemon, desktop, shared, agent, api, db, security, docs, config, rules}, ≤50 chars, imperative, no period.
- Never stage blind. Verify before claiming done.
