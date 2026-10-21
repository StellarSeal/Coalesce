# MCP Pterodactyl Audit — vs pavalso/pterodactyl-mcp

Date: 2026-10-21. Reference: https://github.com/pavalso/pterodactyl-mcp (`@duruma/pterodactyl-mcp` v0.1.2, 93 tools, source-verified).

## Scorecard

| Axis | pavalso | Coalesce | Verdict |
|---|---|---|---|
| Client API coverage | 49 tools | 11 → **31** (this fix) | gap closed on high-value set |
| Admin (ptla_) API | 36 tools | none | **intentional skip** — different key/threat model; add only if panel-ops feature lands |
| Destructive gating | none (flagged in their own design) | env-gated | **ours better** — keep |
| Console/websocket | 8 tools, ring buffer 2000, poll-pattern send | daemon-only stream | **added to MCP** (connect/read/send/disconnect) |
| Transport | HTTP (unauthenticated!) + stdio | stdio only | ours safer; HTTP only if remote desktop split ever needed |
| Response format | pretty JSON text, isError on failure | same | parity |
| Pagination | pass-through page/per_page | first page only | page param added on list tools |
| Coalesce memory | — | memory_write/read | ours unique, keep |

## Gap closure (this audit's fix)

**Added — file ops:** `files_rename`, `files_copy`, `files_compress`, `files_decompress`, `files_create_folder`, `files_pull`*, `files_delete`*
**Added — backups:** `backups_list`, `backup_create`, `backup_download_url`, `backup_lock`, `backup_restore`*, `backup_delete`*
**Added — console:** `console_connect`, `console_read` (ring buffer 2000, `since` filter), `console_send`, `console_disconnect`
**Added — misc:** `get_activity`, `startup_variables_list`, `startup_variable_update`; `list_servers` gains `page`
(*) = destructive-gated (`COALESCE_MCP_ALLOW_DESTRUCTIVE=1`)

## Follow-up (commit 54e6350): full client-scope coverage — 54 tools

Added per "all viable tools, admin excluded": `files_chmod`*, schedules (`schedules_list`, `schedule_get`, `schedule_create`, `schedule_update`, `schedule_execute`*, `schedule_delete`*, `schedule_task_create`, `schedule_task_delete`*), allocations (`allocations_list`, `allocation_set_primary`*), databases (`databases_list`, `database_create`, `database_rotate_password`*, `database_delete`*), subusers (`subusers_list`, `subuser_create`*, `subuser_update`*, `subuser_delete`*), settings (`server_rename`, `server_set_docker_image`*).

Directive update (2026-10-21 15:00): `server_reinstall` **removed** (tool + client method — data-wipe op stays out of agent reach; restore via `backup_restore` remains the recovery path). Startup editing **permitted**: `startup_variables_list` + `startup_variable_update` live and ungated. Tool count: 53.

Still excluded: admin/ptla_ scope (by directive), account/API-key management (privilege-escalation vector — agent could mint itself keys), file upload multipart (signed URL only via `file_download` pattern; `file_write`+`files_pull` cover agent flows). `files_chmod` body shape unverified against live panel (`ponytail` in client).

## Deliberate skips (YAGNI)

- Admin scope (36 tools) — panel operator domain, not per-server agent domain.
- Schedules, databases, subusers, account/API-key mgmt, server rename/reinstall/docker-image — not in agent loop's path; add on demand.
- `update_schedule_task` — reference lacks it too.
- File upload from local machine — `file_write` + `files_pull` cover agent flows.
- HTTP transport — unauthenticated in reference; stdio is our only exposure surface.

## Notes

- `backup_create` before `file_write` is the agent safety pattern: snapshot → patch → verify → restore on failure. Agent loop prompt should enforce this order (Increment 8 hook).
- Reference uses short server IDs; panel routes accept both short and full UUID — our `uuid` param unchanged.
