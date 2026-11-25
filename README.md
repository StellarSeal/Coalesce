<div align="center">
  <img src="public/images/logo.png" alt="Coalesce Logo" width="460" />
  <h1>Coalesce</h1>
  <p><strong>Autonomous AI Minecraft Server Engineering &amp; Operations Agent</strong></p>

  [![Version](https://img.shields.io/badge/Version-2026.11--alpha.02-8a63d2?style=flat-square)](https://github.com/StellarSeal/Coalesce/releases)
  [![Releases](https://img.shields.io/badge/Downloads-Releases-2ea44f?style=flat-square)](https://github.com/StellarSeal/Coalesce/releases)
  [![Platform](https://img.shields.io/badge/Platform-Windows_%7C_macOS_(experimental)-0078d4?style=flat-square)](#platform-support)
  [![Desktop](https://img.shields.io/badge/Desktop-Tauri_v2_%7C_React-24c8db?style=flat-square)](apps/desktop)
  [![Daemon](https://img.shields.io/badge/Daemon-Bun_%7C_TypeScript-fbf0df?style=flat-square)](apps/daemon)
  [![Database](https://img.shields.io/badge/Memory-SQLite_WAL-003b57?style=flat-square)](apps/daemon/src/db)

  <p><a href="https://github.com/StellarSeal/Coalesce/releases"><strong>Download Latest Windows Installer (Releases)</strong></a></p>
</div>

---

**Coalesce** is an autonomous desktop agent for Windows engineered to maintain, investigate, and repair remote Pterodactyl-managed Minecraft servers. It pairs an autonomous agentic loop with server-specific persistent memory, reading live server logs and stack traces, diagnosing performance anomalies and crash loops, synthesizing local configuration or plugin patches, and deploying validated remediation payloads directly to remote server nodes.

> [!NOTE]
> **Active Alpha Development:** Coalesce is currently in `v2026.11-alpha.02` (Windows package `26.11.2`). The core loop is operational end to end: an installable Windows desktop app with bundled daemon and MCP sidecars, auto-updates, authenticated loopback IPC, streaming agent chat with Plan Mode and exact-call approval gates on destructive actions, local large/binary file caching, skill discovery, persistent SQLite memory, and client-bounded Pterodactyl control — with automated tests for the daemon and desktop engines, run in CI. Interfaces and schemas may still shift between releases.

<a id="platform-support"></a>

> [!WARNING]
> **macOS is experimental.** An Apple Silicon (`aarch64`) `.dmg` is built in CI and attached to releases, but it is ad-hoc signed and **not notarized**, so Gatekeeper blocks it until you allow it under *System Settings → Privacy & Security*. Known gaps: CLI agent child processes can outlive the app on quit, stale-daemon port reclaim is not implemented, and goose MCP registration targets the Windows config path. Windows x64 is the supported platform.

---

## Highlights & Features

- **Native Windows Desktop Experience:** Ultra-lightweight Tauri v2 frontend pairing React and TypeScript with native Windows tray support, live console drawer, inline tool/approval cards, and low memory footprint.
- **Autonomous Investigation & Patching Loop:** Evaluates real-time server log streams, diagnoses TPS degradation, exceptions, and configuration issues, and follows a structured `Understand → Plan → Implement → Review → Record` pipeline with Plan Mode read-only gating.
- **Client-Bounded Pterodactyl Control:** Direct client API (`ptlc_`) integration covering power actions, console command dispatch, and remote filesystem operations strictly within the user's assigned server permissions. An optional application key (`ptla_`) enriches metadata for client-visible servers only and never widens access or bypasses client permissions. User and file-permission mutations are excluded by design.
- **Large File & Binary Workspace Caching:** Large text files (>1,000 lines or >100 KB) are cached locally in the per-server workspace `files/` directory and inspected in bounded slices. Binary distributions (`.jar`, archives, native libraries, executables up to 256 MiB) are downloaded as exact bytes with size and SHA256 verification, never decoded as text or executed.
- **Color-Aware Config Matching:** Strips Minecraft color and formatting codes (`&`/`§`, hex, MiniMessage tags) in temporary comparison views while preserving raw formatting in files, and infers abbreviated or contextually related item/setting names before proposing targeted edits.
- **Backend Agent Mirroring & Skills:** 1:1 conversations with installed CLI agents (Goose and OpenCode are verified; Claude, Codex, Antigravity, and Crush are detected but disabled until their launch flags are verified) via headless runs. Each Coalesce chat maps to one isolated `chats/<sessionId>` workspace; deleting the chat purges its mirrored backend session (the local chat folder is kept). Project and user skills from `.agents/skills` and `.claude/skills` are discovered automatically and exposed to both the native loop and CLI agents via MCP (`skills_list`, `load_skill`).
- **Hardened Security & Credential Isolation:** Secrets are wrapped in `jose` HS256 signed JWTs and persisted as Windows DPAPI (`CurrentUser`) encrypted files (`%APPDATA%\coalesce\creds\*.bin`), or in the login Keychain on macOS. Panel API keys never reach SQLite or logs; note that tool output the agent reads (for example plugin configs) is kept in the local chat history. Desktop↔daemon IPC uses a per-run bearer token that never touches disk. Destructive tools run only after exact, per-call operator approval, and a CLI agent that cannot be restricted to Coalesce tools is refused rather than run unrestricted.
- **Self-Cleaning, Supervised Daemon Lifecycle:** The bundled sidecar is tied to the app's lifetime three ways — a Windows job object (kill-on-close), a parent watchdog (daemon polls the desktop PID and self-terminates), and IPC port reclaim (stale sidecars are terminated before spawn) — so an orphaned daemon can never hold the loopback port against the next run. If the daemon crashes, the desktop restarts it with backoff. Every build writes a rotating log (daemon output included) to `%LOCALAPPDATA%\vn.lucky.coalesce.desktop\logs` on Windows or `~/Library/Logs/vn.lucky.coalesce.desktop` on macOS.
- **Status-Driven Startup:** The window opens immediately while the daemon starts off the UI thread. The splash reports the real stage (starting daemon, loading workspace, ready), offers Retry on failure, and opens first-run onboarding only after a successful empty panel query. Transitions animate opacity and transform only and honor reduced motion.
- **Branded Installers:** One-command production bundles (`bun run installer`) emit a custom NSIS `.exe` and WiX `.msi` with Coalesce-branded welcome wizards, plus SHA256 checksums. Prebuilt Windows installers (`Coalesce_26.11.2_x64-setup.exe`, `Coalesce_26.11.2_x64_en-US.msi`, and `Coalesce_26.11.2_SHA256SUMS.txt`) are published on the [**GitHub Releases**](https://github.com/StellarSeal/Coalesce/releases) page.

---

## Current Features

| Area | Feature | Current Commit |
| :--- | :--- | :--- |
| **Desktop** | Tauri v2 Windows shell, tray integration, and local IPC bridge | [`6e3166b`](https://github.com/StellarSeal/Coalesce/commit/6e3166b) |
| **Desktop** | Codex-style operator workspace and live server console drawer | [`cd0d0eb`](https://github.com/StellarSeal/Coalesce/commit/cd0d0eb) |
| **Desktop** | Modernized onboarding wizard, panel setup flow, and client-key labeling | [`19d286a`](https://github.com/StellarSeal/Coalesce/commit/19d286a) |
| **Desktop** | Modals, tool history, docs viewer, bulk delete, and per-server settings | [`6b449b2`](https://github.com/StellarSeal/Coalesce/commit/6b449b2) |
| **Desktop** | Inline tool timeline cards and approval cards with deep secret redaction | [`8dc95c4`](https://github.com/StellarSeal/Coalesce/commit/8dc95c4) |
| **Desktop** | Persistent operator message display and per-session busy state | [`3c14503`](https://github.com/StellarSeal/Coalesce/commit/3c14503) |
| **Desktop** | Agent/model pickers, 128k context filter, and one-click CLI rescan | [`c9b5f20`](https://github.com/StellarSeal/Coalesce/commit/c9b5f20) |
| **Installer** | Branded NSIS `.exe` and WiX `.msi` installer pipeline with SHA256 sums | [`4b6383e`](https://github.com/StellarSeal/Coalesce/commit/4b6383e) |
| **Installer** | Post-build local app updater with daemon stop/replacement handling | [`50db1aa`](https://github.com/StellarSeal/Coalesce/commit/50db1aa) |
| **Agent** | Native tool-calling loop with verification nudge and operator stop control | [`d34040b`](https://github.com/StellarSeal/Coalesce/commit/d34040b) |
| **Agent** | Plan Mode read-only enforcement and `plan_write` rollback plans | [`d34040b`](https://github.com/StellarSeal/Coalesce/commit/d34040b) |
| **Agent** | Live reply and CLI event streaming with mid-run WebSocket reconnect resume | [`2681ce9`](https://github.com/StellarSeal/Coalesce/commit/2681ce9) |
| **Agent** | 1:1 mirrored backend CLI sessions in isolated per-chat directories | [`d8b872d`](https://github.com/StellarSeal/Coalesce/commit/d8b872d) |
| **Agent** | Verified CLI gating (`goose` extension isolation, `opencode` permission deny) | [`0b825dd`](https://github.com/StellarSeal/Coalesce/commit/0b825dd) |
| **Agent** | Provider/CLI connection warmup with temporary probe session cleanup | [`d3bfd9b`](https://github.com/StellarSeal/Coalesce/commit/d3bfd9b) |
| **Skills** | Local skill discovery (`.agents/skills`, `.claude/skills`) and MCP skill tools | [`19d286a`](https://github.com/StellarSeal/Coalesce/commit/19d286a) |
| **Directives** | Global rules for permissions, large/binary files, and color-code matching | [`19d286a`](https://github.com/StellarSeal/Coalesce/commit/19d286a) |
| **Pterodactyl** | Client-key server discovery with optional application-key metadata enrichment | [`19d286a`](https://github.com/StellarSeal/Coalesce/commit/19d286a) |
| **Pterodactyl** | Root/stock server list fallback, pagination walk, and 204 write handling | [`6a1139a`](https://github.com/StellarSeal/Coalesce/commit/6a1139a) |
| **Pterodactyl** | Wings console WebSocket streaming with panel `Origin` header | [`75d52b0`](https://github.com/StellarSeal/Coalesce/commit/75d52b0) |
| **MCP** | Bundled `coalesce-mcp` stdio server covering client-scope panel operations | [`19d286a`](https://github.com/StellarSeal/Coalesce/commit/19d286a) |
| **Workspace** | Per-server docs, remote tree walk, sliced local reads, and binary cache | [`19d286a`](https://github.com/StellarSeal/Coalesce/commit/19d286a) |
| **Security** | DPAPI `CurrentUser` encrypted credential files with JWT-signed wrapping | [`b48cf20`](https://github.com/StellarSeal/Coalesce/commit/b48cf20) |
| **Security** | Loopback-bound daemon IPC with bearer auth and origin allowlisting | [`c3e145c`](https://github.com/StellarSeal/Coalesce/commit/c3e145c) |
| **Security** | Per-call exact-argument approval gate across native tools and CLI MCP calls | [`0b825dd`](https://github.com/StellarSeal/Coalesce/commit/0b825dd) |
| **Storage** | SQLite WAL store, turn distillation, foreign-key cleanup, and crash recovery | [`7ea7969`](https://github.com/StellarSeal/Coalesce/commit/7ea7969) |
| **Lifecycle** | Windows Job Object ownership, parent-PID watchdog, port reclaim, and clean exit | [`d7edb94`](https://github.com/StellarSeal/Coalesce/commit/d7edb94) |

---

## Architecture At A Glance

![Coalesce System Architecture](public/images/architecture.gif)

Interactive visualization: [`public/images/architecture.html`](public/images/architecture.html) · Companion notes: [`public/images/architecture.md`](public/images/architecture.md)

| Workspace Package | Role | Technology Stack |
| :--- | :--- | :--- |
| **`apps/desktop`** | Windows desktop interface, server status dashboard, task triggers, and operator chat | Tauri v2, React 19, TypeScript, Vite 7 |
| **`apps/daemon`** | Autonomous reasoning loop, Pterodactyl client, MCP server, SQLite memory store, and DPAPI/JWT security | Bun, TypeScript, `bun:sqlite`, `jose` |
| **`shared`** | Canonical data models, server profiles, memory records, execution logs, and task contracts | TypeScript |

---

## Agent Task Pipeline & Remediation Workflow

The stage table below maps each execution stage to its implementation, tracing the operator → UI → daemon → agent CLI → Pterodactyl round trip, including credential unwrapping (JWT → DPAPI), headless CLI dispatch, and SQLite persistence.

| Execution Stage | Pipeline Action | Implementation Detail |
| :---: | :--- | :--- |
| **1. Trigger** | Operator initiates task via Windows UI | Desktop sends a chat turn across local IPC to the daemon |
| **2. Context Retrieval** | Context hydrate, skill scan & file cache | Daemon loads `server_memories`, workspace docs, and installed skills; large text and binary files are cached locally into `files/` |
| **3. Reasoning & Plan** | Root-cause evaluation & plan generation | Agent inspects sliced configs (stripping color codes for comparison only) and proposes numbered steps with a rollback note |
| **4. Approval & Deployment** | Exact-call operator gate & verification | Destructive calls require exact per-call approval; after writes or commands, a follow-up read verifies the result |
| **5. Memory Ingestion** | Context retention & execution log | Turn outcomes and distilled session notes are committed to `execution_logs` and `server_memories` |

---

## Core Modules & Data Flow

### 1. Persistent Server Memory Schema (`apps/daemon/src/db`)
Coalesce maintains contextual continuity across server reboots and agent runs via SQLite:
- `servers`: Stores remote panel URL, Node ID, Server UUID, and credential target reference (`credentials_ref`).
- `server_memories`: Maps server UUID to persistent context chunks, historical bug-fix patches, recurring log anomaly signatures, and distilled session notes (`bugfix`, `anomaly`, `context`, `session`).
- `execution_logs`: Full audit log of tasks performed, summaries, execution statuses (`success`, `failed`, `rolled_back`, `investigated`, `interrupted`), and timestamps.

### 2. Remote Management Client & Workspace (`apps/daemon/src/api`, `apps/daemon/src/workspace`)
Direct interface with Pterodactyl client endpoints and per-server local cache:
- Client-scoped server discovery (`ptlc_`) with optional application-key (`ptla_`) metadata enrichment for visible servers only
- Power actions (`start`, `stop`, `restart`, `kill`) and console command dispatch
- File management (directory listing, sliced text reads, exact-byte binary downloads with SHA256 hashes, and approval-gated file writes)

### 3. Local Security Layer (`apps/daemon/src/security`)
- Panel API keys are wrapped in HS256-signed JWTs (`jose`) and stored as DPAPI (`CurrentUser`) encrypted blobs under `%APPDATA%\coalesce\creds\`, never persisted in plaintext configurations.
- Inter-process communication and MCP approval tokens are authenticated over loopback with per-turn/per-call verification.

### 4. Backend Agent Bridge & Skills (`apps/daemon/src/agent`, `apps/daemon/src/skills`)
- Agent replies use adaptive Markdown: concise paragraphs, selective emphasis, headings, lists, metric tables, and code blocks where useful instead of a fixed report template.
- Windows maintenance reinstalls refresh all bundled components, checking daemon/MCP locks before replacing files. Installed agents prefer the adjacent MCP sidecar over stale development overrides.
- Console connections wait for Wings authentication before requesting logs. Failed connections report actionable errors; reconnects refresh authentication without replaying console commands.
- Startup warm-up is passive (provider model list and panel checks). Installed agent CLIs are no longer sent a model request at launch; a CLI is probed on demand when its last probe failed, and the daemon logs boot and warm-up timings.
- Claude Code and Codex fall back to public model IDs from Anthropic documentation and the OpenAI SDK catalog when no verified native listing exists. Public IDs do not confirm account access; Crush model discovery remains unchanged.
- Antigravity discovers model IDs through `agy models`; execution remains disabled until its launch restrictions are verified.
- Detects installed agent CLIs. Goose and OpenCode run headless (prompt on stdin, streamed output); Claude, Codex, Antigravity, and Crush are shown as unsupported until verified. ACP is used only to delete a Goose session.
- CLI turns are restricted per turn: Goose runs with only the Coalesce MCP extension, OpenCode runs with host shell and edit denied, and destructive Coalesce MCP calls ask the operator for exact approval.
- CLI turns surface parsed, redacted diagnostics on non-zero exit or timeout instead of generic exit codes, resolving direct Windows binaries to avoid cmd.exe shim leaks.
- Discovers local skills from project and user `.agents/skills` and `.claude/skills` directories (project precedence) and exposes them on demand via `skills_list` and `load_skill`.
- Conversations mirror 1:1: one Coalesce chat = one backend session, bound in SQLite (`agent_cli`, `agent_ref`, and `agent_model` on `chat_sessions`) and executed inside the server workspace's `chats/<sessionId>` directory.
- Deleting a chat (or server) purges the mirrored backend session; the Coalesce context prefix rides only the first turn of a conversation.

---

## Building from Source

### Prerequisites
- **Node.js** 20+ and **npm**
- **[Bun](https://bun.sh)** (runtime for daemon and background tools)
- **[Rust & Cargo](https://rustup.rs/)** (required for compiling the Tauri v2 desktop application)
- **Windows 10 / 11** (x64), or **macOS** on Apple Silicon (experimental)

### Setup & Development
```bash
# Clone the repository
git clone https://github.com/LUCKYVN-NETWORK/Coalesce.git
cd Coalesce

# Install root workspace dependencies
npm install

# Run the agent daemon in development mode (requires Bun)
npm run daemon

# Run the desktop UI in development mode
npm run desktop
```

### Production Installers
```bash
# Windows x64: branded NSIS .exe + WiX .msi into ./installer (gitignored)
# macOS arm64 (experimental): ad-hoc signed .dmg into ./installer
cd apps/desktop
bun run installer
```
Compiles the daemon/MCP sidecars into an isolated scratch dir, builds the platform's bundles (with the custom Coalesce welcome wizards on Windows), and publishes them with a `SHA256SUMS` file. Requires the Tauri prerequisites above (on Windows, the Visual Studio C++ build tools); NSIS/WiX toolchains are fetched automatically on first run.

---

## AI Assistance

Portions of Coalesce are developed with the aid of AI coding assistants. All AI-assisted changes are reviewed, tested, and approved by the project team before release.

---

## Credits

- Developed by the **LUCKYVN-NETWORK** team for automated Minecraft server operations and maintenance.
