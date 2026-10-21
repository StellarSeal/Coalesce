# MCP Setup — Pterodactyl for Agentic Providers

`apps/daemon/src/mcp/server.ts` exposes Pterodactyl capabilities over MCP (stdio) so external agentic tools (OpenCode, Crush, Claude Code, any MCP client) can manage servers.

## Tools exposed

| Tool | Notes |
|---|---|
| `list_servers`, `get_server`, `get_resources` | Read-only inventory + live stats |
| `power` | start/stop/restart/kill — **gated** by `COALESCE_MCP_ALLOW_DESTRUCTIVE=1` |
| `send_command` | Console command to running server |
| `files_list`, `file_read` | Remote filesystem read |
| `file_write` | **Gated** same as `power` |
| `file_download` | Signed one-time URL |
| `memory_write`, `memory_read` | Coalesce persistent server memory (SQLite) |

## Environment

| Var | Required | Notes |
|---|---|---|
| `COALESCE_PANEL_URL` | yes | Panel base URL |
| `COALESCE_PTERO_KEY` | one of | `ptlc_` client key |
| `COALESCE_CRED_REF` | one of | Windows Credential Manager target holding the key |
| `COALESCE_MCP_ALLOW_DESTRUCTIVE` | no | `1` enables power + file_write |
| `COALESCE_DB_PATH` | no | SQLite path (default `coalesce.db`) |

## OpenCode (`opencode.json`, project or global)

```json
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "coalesce": {
      "type": "local",
      "command": ["bun", "run", "E:/LuckyVN/Coalesce/apps/daemon/src/mcp/server.ts"],
      "enabled": true,
      "environment": {
        "COALESCE_PANEL_URL": "https://panel.example.com",
        "COALESCE_PTERO_KEY": "ptlc_..."
      }
    }
  }
}
```

## Crush (`~/.config/crush/config.json`)

```json
{
  "mcpServers": {
    "coalesce": {
      "command": "bun",
      "args": ["run", "E:/LuckyVN/Coalesce/apps/daemon/src/mcp/server.ts"],
      "env": {
        "COALESCE_PANEL_URL": "https://panel.example.com",
        "COALESCE_PTERO_KEY": "ptlc_..."
      }
    }
  }
}
```

## Claude Code

```bash
claude mcp add coalesce --env COALESCE_PANEL_URL=https://panel.example.com --env COALESCE_PTERO_KEY=ptlc_... -- bun run E:/LuckyVN/Coalesce/apps/daemon/src/mcp/server.ts
```

## Security notes

- Prefer `COALESCE_CRED_REF` over embedding `ptlc_` keys in provider config files (configs are often committed).
- Destructive tools stay blocked by default; enable per-machine, never in shared config.
- ponytail: config snippets written from provider conventions as of 2026-10 — verify against current OpenCode/Crush docs on first wire-up.
