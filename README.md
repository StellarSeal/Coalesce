<div align="center">
  <br />
  <img src="public/images/logo.png" alt="Coalesce" width="320" />
  <h1>Coalesce</h1>
  <p><strong>Local operations console and harness bridge for Pterodactyl Minecraft servers</strong></p>

  <p>
    <a href="https://github.com/StellarSeal/Coalesce/releases"><img src="https://img.shields.io/badge/Version-2026.11--alpha.02-A17AFF?style=for-the-badge" alt="Version 2026.11-alpha.02" /></a>
    <a href="https://www.microsoft.com/windows"><img src="https://img.shields.io/badge/Platform-Windows_x64_%7C_macOS_(exp)-0284c7?style=for-the-badge" alt="Platform Windows x64 | macOS experimental" /></a>
    <a href="apps/desktop"><img src="https://img.shields.io/badge/Desktop-Tauri_v2_%7C_React_19-6366f1?style=for-the-badge" alt="Desktop Tauri v2 | React 19" /></a>
    <a href="apps/daemon"><img src="https://img.shields.io/badge/Daemon-Bun_%7C_SQLite_v7-16a34a?style=for-the-badge" alt="Daemon Bun | SQLite v7" /></a>
    <img src="https://img.shields.io/badge/Status-Alpha-0ea5e9?style=for-the-badge" alt="Status: Alpha" />
  </p>

  <p>
    <a href="#architecture--highlights">Highlights</a> &nbsp;&bull;&nbsp;
    <a href="#architecture">Architecture</a> &nbsp;&bull;&nbsp;
    <a href="#knowledge-pipeline">Knowledge</a> &nbsp;&bull;&nbsp;
    <a href="#harnesses--mcp">Harnesses &amp; MCP</a> &nbsp;&bull;&nbsp;
    <a href="#building">Build</a> &nbsp;&bull;&nbsp;
    <a href="#security--configuration">Security</a> &nbsp;&bull;&nbsp;
    <a href="#contributing">Contributing</a>
  </p>
</div>

> [!IMPORTANT]
> **Coalesce is in active alpha (`2026.11-alpha.02`, Windows package `26.11.2`).** The desktop console, daemon, multi-panel MCP server, native SFTP stack, FTS5 knowledge bank, job orchestrator, lease-based scheduler, and discovery swarm run end to end. Review destructive actions carefully before approving them on production servers.

---

**Coalesce** lets server administrators operate remote Pterodactyl-managed Minecraft servers through the coding harnesses already installed on their machine. A single local daemon unifies ACP and CLI harnesses, exposes 58 capability-gated MCP tools across multiple panels, transfers binary payloads over native SFTP, and maintains a reviewed, searchable knowledge bank per server.

> [!NOTE]
> **Platform support:** Windows x64 is the primary supported platform (NSIS `.exe` + WiX `.msi` installers with Job Object process ownership and DPAPI credential storage). Apple Silicon (`aarch64`) macOS `.dmg` builds are experimental and ad-hoc signed.

---

## Architecture &amp; Highlights

<table>
  <tr>
    <td width="50%" valign="top">
      <h3>&#9889; Harness-First Control (ACP &amp; CLI)</h3>
      <p>Directs installed external harnesses through one normalized adapter registry. Supports reusable stdio ACP with permission bridging for Goose, OpenCode, and Antigravity, plus verified streaming CLI adapters for Claude Code and Codex — with automatic fallback, per-session bindings, and host-tool isolation.</p>
    </td>
    <td width="50%" valign="top">
      <h3>&#128268; Unified Multi-Panel MCP</h3>
      <p>Exposes <strong>58 tools</strong> over stdio (<code>coalesce-mcp</code>) backed by a single typed capability registry. Resolves servers across multiple Pterodactyl panels using OS-vaulted credential references, so external harnesses can read server state, query knowledge, or propose drafts without ever seeing raw API keys.</p>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <h3>&#128218; Curated Knowledge Bank</h3>
      <p>Stores per-server Markdown, JSON, and CSV documentation in SQLite FTS5 (schema v7) with BM25 ranking. Extracts <code>[observed]</code>, <code>[owner]</code>, and <code>[inferred]</code> claims, pseudonymizes identifiers with a local salt, enforces <code>candidate &rarr; reviewed &rarr; published</code> promotion, and logs writes to <code>ops-log.md</code>.</p>
    </td>
    <td width="50%" valign="top">
      <h3>&#128376; Scoped Discovery Swarms</h3>
      <p>Runs bounded, read-only discovery across seven shards (<code>overview</code>, <code>plugins</code>, <code>configs</code>, <code>economy</code>, <code>items</code>, <code>raids</code>, <code>roadmap</code>) under a parent orchestrator job. Drafts are redacted, audited for blockers and duplicates, and held strictly as candidates until an operator approves publication.</p>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <h3>&#128193; Native SFTP &amp; Safe Transfers</h3>
      <p>Built on <code>ssh2</code> with TOFU host-key pinning, read-only mode enabled by default, separate credential scoping, bounded streaming reads and log tailing, SHA-256 verified binary downloads, rollback-safe staged uploads (<code>posix_rename</code> / <code>backup_swap</code>), and deterministic scoped snapshot mirroring.</p>
    </td>
    <td width="50%" valign="top">
      <h3>&#128274; Credential Isolation &amp; Approvals</h3>
      <p>Wraps panel and SFTP secrets in HS256 JWTs stored via Windows DPAPI (<code>CurrentUser</code>) or macOS Keychain. Destructive remote calls require exact, one-use per-call operator approval backed by a durable SQLite audit log (<code>operation_approvals</code> and <code>audit_events</code>). Loopback IPC uses per-run bearer authentication.</p>
    </td>
  </tr>
</table>

---

## Architecture

Coalesce runs locally. A single daemon coordinates the 8-view Obsidian desktop console, external agent harnesses, durable storage, credentials, and remote Minecraft infrastructure.

<p align="center">
  <img src="public/images/architecture.svg" alt="Coalesce System Architecture" width="960" />
</p>

| Workspace Package | Role | Stack |
| :--- | :--- | :--- |
| **`apps/desktop`** | 8-view console (`Overview`, `Agent`, `Tasks`, `Knowledge`, `Files / SFTP`, `Console`, `Activity`, `Connections`), approval inbox, bundled offline fonts | Tauri v2, React 19, TypeScript, Vite 7 |
| **`apps/daemon`** | Local IPC/WS server, harness adapters, ACP bridge, multi-panel MCP server, native SFTP, FTS5 knowledge bank, job orchestrator, lease scheduler, discovery swarm | Bun, TypeScript, `bun:sqlite`, `ssh2`, `jose` |
| **`shared`** | Canonical server identity, capability, harness, SFTP, knowledge, job, scheduler, and swarm type contracts | TypeScript |

---

## Knowledge Pipeline

Seven read-only discovery shards collect evidence from server snapshots. Redacted drafts are audited for credential leaks, missing claims, and duplicate hashes before an operator reviews and publishes them to the searchable knowledge bank.

<p align="center">
  <img src="public/images/knowledge-flow.svg" alt="Coalesce Knowledge and Swarm Pipeline" width="960" />
</p>

Existing `.stellabot`-style knowledge directories can be imported non-destructively (Markdown, JSON, and CSV only; skipping `work/`, `__pycache__/`, `.sftp/`, logs, scripts, and credential files).

---

## Harnesses &amp; MCP

| Harness | Transport | Status | Isolation &amp; Capabilities |
| :--- | :--- | :--- | :--- |
| **Goose** | ACP (CLI fallback) | Verified | Stdio ACP, permission bridge, MCP-only extension isolation |
| **OpenCode** | ACP (CLI fallback) | Verified | Stdio ACP, permission bridge, host shell/edit denied per run |
| **Antigravity** | ACP | Verified | Stdio ACP, sandboxed plan mode, model listing (`agy models`) |
| **Claude Code** | ACP (`claude-agent-acp`) / CLI stream | Verified | Permission bridge, disallowed host tools, strict MCP config |
| **Codex** | ACP (`codex-acp`) / CLI stream | Verified | Permission bridge, read-only sandbox, thread resume |

Register `coalesce-mcp` into any supported harness without writing plaintext API keys:

```bash
cd apps/daemon
bun run src/mcp/register.ts all      # claude | codex | opencode | goose | crush | all
```

---

## Building

### Prerequisites

- **Node.js** 20+ and **Bun** (daemon runtime and compiler)
- **Rust &amp; Cargo** (Tauri v2 desktop binary)
- **Visual Studio C++ Build Tools** on Windows x64

### Development &amp; Verification

```bash
# Install workspace dependencies
npm install

# Run daemon and desktop in development
npm run daemon
npm run desktop

# Typecheck and run offline test suites
cd apps/daemon && bun test ./test    # 251 pass, 1 skip (macOS Keychain on Windows)
cd apps/desktop && bun test ./test   # 59 pass
cd apps/desktop/src-tauri && cargo test   # 8 pass
```

### Production Installers

```bash
cd apps/desktop
bun run installer
```

Compiles `coalesce-daemon` and `coalesce-mcp` sidecars into an isolated scratch directory, builds the Vite frontend (with bundled offline `Inter Variable` and `JetBrains Mono` Vietnamese/Latin subsets), packages Windows NSIS `.exe` + WiX `.msi` bundles (or ad-hoc signed `.dmg` on macOS arm64), and writes `SHA256SUMS.txt` into `./installer/`.

---

## Security &amp; Configuration

| Control | Behavior |
| :--- | :--- |
| **Credential Storage** | Secrets wrapped in HS256 JWTs and encrypted via Windows DPAPI (`CurrentUser`) or macOS Keychain; never written to SQLite or external MCP configs. |
| **IPC Authentication** | Loopback-bound daemon HTTP/WS server with per-run bearer token (in-memory only) and origin allowlisting. |
| **Approval Gates** | All 29 destructive MCP tools and mutating native actions require exact, one-use, argument-bound operator approval. |
| **SFTP Safety** | Defaults to `readOnly: true`, uses a separate credential namespace, pins SSH host keys via TOFU, and verifies binary transfers by SHA-256 readback. |
| **Task Scheduling** | SQLite-backed orchestrator (v6) and lease-based scheduler (v7) serialize mutating jobs per server and respect `desktop_only` vs `always` modes. |
| **Log Redaction** | Automatic secret redaction (`ptlc_`, `ptla_`, `sk-`, `ghp_`, Bearer tokens, quoted/escaped JSON secrets) before storing approvals, audit events, or knowledge drafts. |

---

## Contributing

Read [AGENTS.md](AGENTS.md) for repository boundaries, VoltAgent commit standards, explicit staging rules, and verification requirements.

Developed by the **LUCKYVN-NETWORK** team.
