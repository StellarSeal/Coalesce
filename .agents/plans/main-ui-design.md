# Coalesce Main UI — Design & Increment Plan

Status: DRAFT v1 (2026-10-21). Orchestrator planning for the chat/workspace/UI phase.
Design language: **Codex/Antigravity-esque** — dark, near-black, mono accents, minimal chrome, keyboard-first, zero visual noise.

> **REVISIT 2026-10-21 15:25:** Pterodactyl client now full client-scope (53 MCP tools, `.agents/docs/mcp-audit.md`).
> Inc 8 agent toolset must mirror the high-value subset: `backup_create` before `file_write` (safety order enforced in prompt),
> `get_activity`, `startup_variable_update`, `files_*` ops. `server_reinstall` excluded by directive.
> Inc 6 schema lands in `db/index.ts initDb` (idempotent CREATE IF NOT EXISTS — no versioned runner, embedded single-app DB).

---

## 1. Feature map (requirement → component)

| # | Requirement | Backend | Frontend |
|---|---|---|---|
| 1 | Chat history, per-server | `chat_sessions` + `chat_messages` tables | Sidebar server list → session list |
| 2 | Session context limit | Token budget per session (chars/4 estimate) | Budget meter in composer |
| 3 | Compact (goose port) | Compact service: LLM summary replaces old messages | `/compact` + auto-compact indicator |
| 4 | Global skills integration | Skills loader (`.agents/skills` + `~/.agents/skills`), caveman compression | none (transparent) |
| 5 | Dynamic workspaces | Workspace manager: folder per server, created on first conversation | Workspace explorer (read-only tree) |
| 6 | Inspect dir before fetch | `files_tree` tool (recursive listing) → agent analysis → `fetch_files(paths)` selective | none (agent-driven) |
| 7 | Fetch relevant + preserve path | `fetch_files` writes to `workspaces/<server>/files/<relative-path>` | Workspace explorer |
| 8 | History management | Session CRUD endpoints | Multi-select / select-all, delete, sorted by server |
| 9 | Live agent mirroring | Agent event bus → WS broadcast | Console drawer (activity stream) |
| 10 | Memory/documentation | Agent writes `docs/*.md` in workspace; injected before every task | Docs viewer |
| 11 | Per-server setup | `setup.json` in workspace; first-conversation gate | Setup modal (description, context, notes) |

## 2. Data model (SQLite v2)

```sql
CREATE TABLE chat_sessions (
  id TEXT PRIMARY KEY,
  server_uuid TEXT NOT NULL REFERENCES servers(uuid),
  title TEXT NOT NULL DEFAULT 'New session',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  compacted_at TEXT,          -- last compact time, null = never
  context_tokens INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE chat_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL REFERENCES chat_sessions(id),
  role TEXT NOT NULL CHECK (role IN ('system','user','assistant','tool')),
  content TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE server_workspaces (
  server_uuid TEXT PRIMARY KEY REFERENCES servers(uuid),
  path TEXT NOT NULL,         -- absolute workspace folder
  setup_done INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
```
Docs are **files, not rows** — `workspaces/<server>/docs/*.md` is the source of truth (agent-written, human-editable).

## 3. Workspace layout (dynamic, no overlap)

```
workspaces/
  <server-slug>/              # slug = short uuid; created ONLY on first conversation
    setup.json                 # per-server setup answers (description, context, conventions)
    docs/                      # discovery notes, session summaries, lookup-before-task material
    files/                     # fetched server files — paths preserved relative to server root
      plugins/MyPlugin/config.yml
      server.properties
```
- One folder per server, ever. No shared state between servers.
- Creation is lazy: `ensureWorkspace(serverUuid)` called on first message, not on profile registration.

## 4. Context pipeline (limit + compact)

```
user msg → append → budget check → [over?] → compact → continue
```
- Budget: `COALESCE_CONTEXT_LIMIT` tokens (default 32_000), estimate = chars/4. `ponytail`: no tokenizer dep; swap for real tokenizer if estimates misbehave.
- Compact (goose port, verified — see `.agents/docs/goose-compact-skills.md`):
  - Trigger: auto when `context_tokens ≥ 0.8 × limit` before an inference; manual `/compact`; reactive on context-overflow error (max 2/session).
  - Algorithm: LLM summarizes **all** agent-visible messages → structured JSON (`user_intent`, `technical_concepts`, `files[{path,summary,key_code}]`, `errors_and_fixes`, `pending_tasks`, `current_work`, `next_step`) → rendered as markdown summary.
  - Storage: summary = **user-role agent-only message**; original messages **kept in DB but flagged `agent_invisible`** (UI still shows them); most recent user message re-appended verbatim; assistant "context was compacted" continuation message appended.
  - Overflow ladder: if summarizer itself overflows, drop tool responses middle-outwards (0/10/20/50/100%) and retry.
- Docs lookup: before every task, `docs/*.md` (capped) + `server_memories` rows hydrate the system prompt — "always look-up before performing a task".

## 5. Skills integration

- Scan order: project `.agents/skills/*/SKILL.md`, then global `~/.agents/skills/*/SKILL.md` (project wins on name collision).
- Frontmatter: `name` (lowercase-hyphens, required) + `description` (required) + optional `metadata` map; body = markdown instructions; `$ARGUMENTS` placeholder; supporting files enumerated.
- Injection (goose port, verified): system prompt gets **only a `# Skills` index** (`- name: description`); full body loaded on demand via `load_skill(name, args)` tool → `# Loaded Skill: {name}` + body with `$ARGUMENTS` substituted. Miss → fuzzy suggestion. NOT all-at-once.
- Caveman compression: if a `caveman`/`caveman-compress` skill is present, its compressor applies to skill bodies before injection.
- CrewAI orchestration: if `.agents/recipes/` or crewai agents exist, expose `delegate_task` tool that shells the crew. `ponytail`: integration point only — wire when a crew actually exists on this host.

## 6. Agent event bus (live mirroring)

Agent loop emits typed events → same WS server, new `/agent` channel:
```
{ type: "agent:task_start", task_id, server_uuid }
{ type: "agent:iteration",  task_id, n }
{ type: "agent:tool",      task_id, tool, args_preview }
{ type: "agent:tool_result", task_id, tool, ok }
{ type: "agent:status",    task_id, status }   // running | waiting_confirm | done | failed
{ type: "agent:done",     task_id, summary }
```
Desktop console drawer renders this stream verbatim (mono, timestamped).

## 7. UI shell (Codex/Antigravity-esque)

```
┌────────────┬────────────────────────────────┐
│ SERVERS    │  chat transcript (mono body)   │
│  ▸ srv-a   │  …                             │
│  ▸ srv-b   │  ────────────────────────────  │
│ SESSIONS   │  composer ▌   [ctx: 12.4k/32k] │
│  (multi-   │────────────────────────────────│
│   select)  │  console drawer (agent mirror)  │
└────────────┴────────────────────────────────┘
```
- Palette: bg `#0d0d0d`, panel `#141414`, text `#e6e6e6`, accent `#7aa2f7`, muted `#565656`. Mono font stack (`ui-monospace`).
- No UI framework. Plain CSS + tokens file. `ponytail`: reach for Radix/headless only if accessibility primitives demand it.
- Views: `ServerSidebar`, `ChatView` (`MessageList`, `Composer`), `ConsoleDrawer`, `SetupModal`, `HistoryManager` (multi-select), `WorkspaceExplorer`, `DocsViewer`.
- Runs against daemon IPC over HTTP/WS via Vite dev server; Tauri wrap lands with Increment 4 (Rust).

## 8. IPC surface additions

```
GET/POST   /sessions?server=uuid        list/create
GET        /sessions/:id/messages       history
POST       /sessions/:id/messages       send (runs agent turn)
DELETE     /sessions (body: ids[])      multi-delete
POST       /sessions/:id/compact        manual compact
GET        /workspace/:uuid/tree        fetched-file tree
GET        /workspace/:uuid/docs        doc list + contents
POST       /workspace/:uuid/setup       setup answers (first-conversation gate)
WS /agent                                agent event stream
```

## 9. Sorted increments (dependency order)

| Inc | Scope | Files | Depends | Verify |
|---|---|---|---|---|
| **6** | DB v2: sessions/messages/workspace tables (idempotent, in `initDb`) + session/message/workspace queries | `src/db/index.ts`, `queries.ts`, `shared` types | — | tsc + boot smoke |
| **7** | Workspace manager: `ensureWorkspace`, slug, `setup.json`, `files_tree` + `fetch_files` tools (path-preserving) | `src/workspace/`, `src/agent/tools.ts` | 6 | tsc + fs smoke |
| **8** | Session service: history CRUD, token budget, **compact port**, docs-lookup injection into agent loop | `src/session/`, `src/agent/loop.ts` | 6, 7 | tsc + compact unit smoke |
| **9** | Skills loader: scan, frontmatter, catalog injection, caveman compress | `src/skills/` | 8 (loop hook) | tsc + loader smoke |
| **10** | Agent event bus: typed events → WS `/agent` channel | `src/agent/events.ts`, `src/ipc/server.ts` | 8 | tsc + WS smoke |
| **11** | Desktop UI shell: sidebar, chat, composer, console drawer, CSS tokens | `apps/desktop/src/**` | 8, 10 (IPC contract) | DONE (commit cd0d0eb) |
| **12** | Setup modal, history multi-select, workspace/docs viewers, polish | `apps/desktop/src/**` | 11 | DONE (commit 87acc99) |

Parallelism: 9 can run alongside 8 (both touch loop.ts — coordinate). 11 starts once IPC contract (8+10) is frozen.

## 10. Research dependencies

- goose compact algorithm + skills loading — delegate 20261021_17 in flight; §4/§5 get finalized against its brief.
- UI needs no research (style is a choice, not a lookup).
