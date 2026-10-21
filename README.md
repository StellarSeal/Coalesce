# Coalesce (v2026.10-alpha)

Autonomous agent for Pterodactyl-managed Minecraft servers: log investigation, plugin patches, persistent per-server memory.

## Stack
- **Desktop**: Tauri v2 + React + TypeScript (`apps/desktop`)
- **Agent daemon**: Bun + TypeScript (`apps/daemon`)
- **Memory**: SQLite via `bun:sqlite` (embedded, zero-config)
- **Pterodactyl**: REST/WebSocket client (`apps/daemon/src/api`)
- **Security**: `jose` JWT + Windows Credential Manager (no plaintext tokens)

## Layout
```
apps/desktop   Tauri + React UI
apps/daemon    Bun agent: agent/ api/ db/ security/
shared/        Shared TS types
```

## Prerequisites
- [Bun](https://bun.sh) (daemon runtime)
- Rust toolchain (Tauri build)

## Setup
```
npm install
npm run daemon        # agent daemon (needs Bun)
npm run desktop       # UI dev server
```

Tauri shell (`apps/desktop/src-tauri`) is not scaffolded yet — generate with
`npm create tauri-app@latest` when Rust is installed.

## Status
Alpha scaffold. Daemon entry, SQLite schema, Pterodactyl client, and JWT layer
are stubs — agent loop not implemented.
