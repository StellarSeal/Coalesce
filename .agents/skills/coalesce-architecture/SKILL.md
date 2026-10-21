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
   - Built on Tauri v2 with React and Vite.
   - Provides server status, live telemetry, and prompt dispatch interface.

2. **Daemon Engine (`apps/daemon`):**
   - Run on Bun runtime.
   - Manages autonomous task loop, Pterodactyl client calls, and SQLite persistence.

3. **Database (`apps/daemon/src/db`):**
   - SQLite embedded store via `bun:sqlite` with WAL journal mode.
   - Tables: `servers`, `server_memories`, `execution_logs`.

4. **Security (`apps/daemon/src/security`):**
   - `jose` HS256 JWT encryption for local IPC payload signing.
   - Tokens referenced via Windows Credential Manager keys (`credentials_ref`).
