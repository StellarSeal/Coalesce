# MCP Setup — Pterodactyl for Agentic Providers

`apps/daemon/src/mcp/server.ts` exposes Pterodactyl capabilities over MCP (stdio) so external agentic tools (OpenCode, Crush, goose, Claude Code, any MCP client) can manage servers.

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

## Registration (all providers)

```bash
cd apps/daemon
COALESCE_PANEL_URL=https://panel.example.com COALESCE_PTERO_KEY=ptlc_... bun run src/mcp/register.ts all
# or one provider: opencode | crush | goose
# --project flag → OpenCode config into repo root instead of user-global
```

`register.ts` merges/creates each provider's config idempotently. Auth via `COALESCE_PTERO_KEY` (ptlc_) or `COALESCE_CRED_REF` (Windows Credential Manager target — preferred, keeps keys out of config files).

## Provider formats (verified 2026-10-21)

### OpenCode — `opencode.json` (project root or `%USERPROFILE%\.config\opencode\opencode.json`)
JSON only; no `mcp add` CLI. `command` is an array:
```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "coalesce": {
      "type": "local",
      "command": ["bun", "run", "E:/LuckyVN/Coalesce/apps/daemon/src/mcp/server.ts"],
      "environment": { "COALESCE_PANEL_URL": "https://panel.example.com", "COALESCE_PTERO_KEY": "ptlc_..." },
      "enabled": true
    }
  }
}
```
Sources: https://opencode.ai/docs/mcp-servers/ · https://opencode.ai/docs/config/

### Crush — `crushrc` (project `.\.crushrc` or global `%USERPROFILE%\.config\crush\crushrc`)
Bash script; `mcp add` command (legacy `crush.json` uses `mcp` key with `command` string + `args` array — deprecated):
```bash
mcp add coalesce --type stdio --command bun --args run --args E:/LuckyVN/Coalesce/apps/daemon/src/mcp/server.ts --env COALESCE_PANEL_URL https://panel.example.com --env COALESCE_PTERO_KEY ptlc_...
```
Sources: https://github.com/charmbracelet/crush — `docs/config/README.md`, `schema.json`

### goose — `%APPDATA%\Block\goose\config\config.yaml`
**No `mcp add` CLI** (verified against clap source). Persistent registration is config-file or interactive `goose configure`:
```yaml
extensions:
  coalesce:
    name: coalesce
    display_name: Coalesce
    type: stdio
    enabled: true
    cmd: bun
    args: ["run", "E:/LuckyVN/Coalesce/apps/daemon/src/mcp/server.ts"]
    envs:
      COALESCE_PANEL_URL: "https://panel.example.com"
      COALESCE_PTERO_KEY: "ptlc_..."
    timeout: 300
```
One-shot session: `goose session --with-extension "coalesce:COALESCE_PTERO_KEY=ptlc_... bun run E:/path/server.ts"`.
Verify: `goose info -v` → tools appear as `coalesce__*`.
Sources: https://goose-docs.ai/docs/guides/config-files · https://goose-docs.ai/docs/getting-started/using-extensions

### Claude Code (bonus)
```bash
claude mcp add coalesce --env COALESCE_PANEL_URL=https://panel.example.com --env COALESCE_PTERO_KEY=ptlc_... -- bun run E:/LuckyVN/Coalesce/apps/daemon/src/mcp/server.ts
```

## Security notes

- Prefer `COALESCE_CRED_REF` over embedding `ptlc_` keys in provider config files (configs are often committed).
- Destructive tools stay blocked by default; enable per-machine, never in shared config.
- `register.ts` embeds an absolute `COALESCE_DB_PATH` (provider spawn cwd is unpredictable).
