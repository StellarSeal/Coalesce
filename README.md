<div align="center">
  <img src="public/images/logo.png" alt="Coalesce Logo" width="460" />
  <h1>Coalesce</h1>
  <p><strong>Autonomous AI Minecraft Server Engineering &amp; Operations Agent</strong></p>

  [![Version](https://img.shields.io/badge/Version-2026.10--alpha-8a63d2?style=flat-square)](package.json)
  [![Platform](https://img.shields.io/badge/Platform-Windows-0078d4?style=flat-square)](https://www.microsoft.com/windows)
  [![Desktop](https://img.shields.io/badge/Desktop-Tauri_v2_%7C_React-24c8db?style=flat-square)](apps/desktop)
  [![Daemon](https://img.shields.io/badge/Daemon-Bun_%7C_TypeScript-fbf0df?style=flat-square)](apps/daemon)
  [![Database](https://img.shields.io/badge/Memory-SQLite_WAL-003b57?style=flat-square)](apps/daemon/src/db)
  [![License](https://img.shields.io/badge/License-MIT-16a34a?style=flat-square)](LICENSE)
</div>

---

**Coalesce** is an autonomous desktop agent for Windows engineered to maintain, investigate, and repair remote Pterodactyl-managed Minecraft servers. It pairs an autonomous agentic loop with server-specific persistent memory, reading live server logs and stack traces, diagnosing performance anomalies and crash loops, synthesizing local configuration or plugin patches, and deploying validated remediation payloads directly to remote server nodes.

> [!NOTE]
> **Active Alpha Development:** Coalesce is currently in `v2026.10-alpha`. The core loop is operational end to end: an installable Windows desktop app with a bundled daemon sidecar and auto-updates, authenticated loopback IPC, streaming agent chat with approval gates on destructive actions, persistent SQLite memory, and full Pterodactyl power, command, and file control — covered by e2e tests across desktop, daemon, and agent. Interfaces and schemas may still shift between releases.

---

## Highlights & Features

- **Native Windows Desktop Experience:** Ultra-lightweight Tauri v2 frontend pairing React and TypeScript with native Windows tray support, low memory footprint, and OS credential storage.
- **Autonomous Investigation & Patching Loop:** Evaluates real-time server log streams, diagnoses TPS degradation, exceptions, and exploit attempts, and formulates verifiable remediation patches.
- **Persistent Server-Specific Memory:** Embedded SQLite store with WAL mode preserving contextual knowledge chunks, recurring anomaly patterns, historical bug-fix patches, and action audits across sessions.
- **Remote Pterodactyl Infrastructure Control:** Direct client API integration covering remote server state (start, stop, restart, kill), command dispatch, and remote filesystem read/write operations.
- **Hardened Security & Credential Isolation:** Payloads protected via `jose` HS256 JWT encryption with zero plaintext token exposure, leveraging Windows Credential Manager for local secret storage.

---

## Architecture At A Glance

![Coalesce System Architecture](public/images/architecture.gif)

Interactive visualization: [`public/images/architecture.html`](public/images/architecture.html) · Companion notes: [`public/images/architecture.md`](public/images/architecture.md)

| Workspace Package | Role | Technology Stack |
| :--- | :--- | :--- |
| **`apps/desktop`** | Windows desktop interface, server status dashboard, task triggers, and operator chat | Tauri v2, React 19, TypeScript, Vite 7 |
| **`apps/daemon`** | Autonomous reasoning loop, Pterodactyl client, SQLite memory store, and JWT encryption | Bun, TypeScript, `bun:sqlite`, `jose` |
| **`shared`** | Canonical data models, server profiles, memory records, execution logs, and task contracts | TypeScript |

---

## Agent Task Pipeline & Remediation Workflow

The stage table below maps each execution stage to its implementation, tracing the operator → UI → daemon → agent CLI → Pterodactyl round trip, including credential unwrapping (JWT → DPAPI), headless CLI dispatch, and SQLite persistence.

| Execution Stage | Pipeline Action | Implementation Detail |
| :---: | :--- | :--- |
| **1. Trigger** | Operator initiates task via Windows UI | Desktop dispatches an `AgentTask` across local IPC to the daemon |
| **2. Context Retrieval** | Context hydrate & log ingestion | Daemon queries `server_memories` by `server_uuid` and pulls remote logs via Pterodactyl API |
| **3. Reasoning** | Root-cause evaluation & patch generation | LLM analyzes stack traces and configurations, preparing localized file modifications |
| **4. Deployment & Verification** | Payload delivery and health audit | Modded files are pushed through Pterodactyl file APIs, followed by reload/restart command dispatch and log verification |
| **5. Memory Ingestion** | Context retention & execution log | Final outcome is committed to `execution_logs` and new mitigation learnings are saved to `server_memories` |

---

## Core Modules & Data Flow

### 1. Persistent Server Memory Schema (`apps/daemon/src/db`)
Coalesce maintains contextual continuity across server reboots and agent runs via SQLite:
- `servers`: Stores remote panel URL, Node ID, Server UUID, and the Windows Credential Manager reference key.
- `server_memories`: Maps server UUID to persistent context chunks, historical bug-fix patches, and recurring log anomaly signatures (`bugfix`, `anomaly`, `context`).
- `execution_logs`: Full audit log of tasks performed, summaries, execution statuses (`success`, `failed`, `rolled_back`), and timestamps.

### 2. Remote Management Client (`apps/daemon/src/api`)
Direct interface with Pterodactyl client endpoints:
- Power actions (`start`, `stop`, `restart`, `kill`)
- Server command dispatch (console command execution)
- File management (directory listing, reading config/log files, writing patches)

### 3. Local Security Layer (`apps/daemon/src/security`)
- Panel API keys are resolved from the local Windows Credential Manager (`credentials_ref`), never persisted in plaintext configurations.
- Inter-process communication and local payloads are signed and verified using HS256 JWTs via `jose`.

---

## Building from Source

### Prerequisites
- **Node.js** 20+ and **npm**
- **[Bun](https://bun.sh)** (runtime for daemon and background tools)
- **[Rust & Cargo](https://rustup.rs/)** (required for compiling the Tauri v2 desktop application)
- **Windows 10 / 11**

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

---

## AI Assistance

Portions of Coalesce are developed with the aid of AI coding assistants. All AI-assisted changes are reviewed, tested, and approved by the project team before release.

---

## License & Credits

- Coalesce is licensed under the **[MIT License](LICENSE)**.
- Developed by the **LUCKYVN-NETWORK** team for automated Minecraft server operations and maintenance.
