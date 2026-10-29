// MCP tool catalog for CLI prompts (N2).
//
// A CLI agent reaches Coalesce's tools through the MCP server, not through the
// native registry, so it needs the MCP list â€” not the native one.
//
// The MCP registry lives inline in `mcp/server.ts`: tools are registered against
// a live server object, which cannot be imported without booting a server.
//
// NOR can this module read that file at runtime: the daemon ships as a single
// `bun build --compile` binary, so no source file exists beside it. The list is
// therefore embedded here, and a test fails when it drifts from `server.ts`.
// To regenerate: `bun run scripts/gen-mcp-catalog.ts` (see .agents/tools).

export interface McpToolInfo {
  name: string;
  description: string;
  /** True when the handler consults guard(): gated by COALESCE_MCP_ALLOW_DESTRUCTIVE. */
  destructive: boolean;
}

/** Embedded registry mirror. Kept in sync with server.ts by a drift test. */
export const MCP_TOOLS: McpToolInfo[] = [
  { name: "list_servers", description: "List Pterodactyl servers visible to the API key.", destructive: false },
  { name: "get_server", description: "Get server details: limits, node, egg, relationships.", destructive: false },
  { name: "get_resources", description: "Live resource usage: CPU, memory, disk, network, state.", destructive: false },
  { name: "power", description: "Power action: start | stop | restart | kill. DESTRUCTIVE — gated by COALESCE_MCP_ALLOW_DESTRUCTIVE.", destructive: true },
  { name: "send_command", description: "Send a console command to the running server. DESTRUCTIVE — gated by COALESCE_MCP_ALLOW_DESTRUCTIVE.", destructive: true },
  { name: "files_list", description: "List a directory on the server.", destructive: false },
  { name: "file_read", description: "Read a file's contents (config, plugin config, logs).", destructive: false },
  { name: "file_write", description: "Write/overwrite a file on the server. DESTRUCTIVE — gated by COALESCE_MCP_ALLOW_DESTRUCTIVE.", destructive: true },
  { name: "file_download", description: "Get a signed one-time download URL for a file.", destructive: false },
  { name: "memory_write", description: "Persist a note into Coalesce server memory (bugfix | anomaly | context) for future agent sessions.", destructive: false },
  { name: "memory_read", description: "Read persisted Coalesce memories for a server (past bugfixes, anomalies, context).", destructive: false },
  { name: "files_rename", description: "Rename/move files on the server. DESTRUCTIVE — gated by COALESCE_MCP_ALLOW_DESTRUCTIVE.", destructive: true },
  { name: "files_copy", description: "Copy a file on the server. DESTRUCTIVE — gated by COALESCE_MCP_ALLOW_DESTRUCTIVE.", destructive: true },
  { name: "files_compress", description: "Archive files into a tar.gz on the server. DESTRUCTIVE — gated by COALESCE_MCP_ALLOW_DESTRUCTIVE.", destructive: true },
  { name: "files_decompress", description: "Extract an archive on the server. DESTRUCTIVE — gated by COALESCE_MCP_ALLOW_DESTRUCTIVE.", destructive: true },
  { name: "files_delete", description: "Delete files on the server. DESTRUCTIVE — gated by COALESCE_MCP_ALLOW_DESTRUCTIVE.", destructive: true },
  { name: "files_create_folder", description: "Create a folder on the server. DESTRUCTIVE — gated by COALESCE_MCP_ALLOW_DESTRUCTIVE.", destructive: true },
  { name: "files_pull", description: "Download a remote URL to a directory on the server. DESTRUCTIVE — gated.", destructive: true },
  { name: "get_activity", description: "Per-server activity/audit log from the panel.", destructive: false },
  { name: "backups_list", description: "List backups for a server.", destructive: false },
  { name: "backup_create", description: "Create a backup. DESTRUCTIVE — gated by COALESCE_MCP_ALLOW_DESTRUCTIVE.", destructive: true },
  { name: "backup_download_url", description: "Signed one-time download URL for a backup.", destructive: false },
  { name: "backup_lock", description: "Toggle lock on a backup. DESTRUCTIVE — gated by COALESCE_MCP_ALLOW_DESTRUCTIVE.", destructive: true },
  { name: "backup_restore", description: "Restore a backup. DESTRUCTIVE — gated by COALESCE_MCP_ALLOW_DESTRUCTIVE.", destructive: true },
  { name: "backup_delete", description: "Delete a backup. DESTRUCTIVE — gated by COALESCE_MCP_ALLOW_DESTRUCTIVE.", destructive: true },
  { name: "startup_variables_list", description: "List egg startup variables (server config env).", destructive: false },
  { name: "startup_variable_update", description: "Update a startup variable (e.g. JVM flags, memory). DESTRUCTIVE — gated by COALESCE_MCP_ALLOW_DESTRUCTIVE.", destructive: true },
  { name: "files_chmod", description: "Change file permissions. DESTRUCTIVE — gated by COALESCE_MCP_ALLOW_DESTRUCTIVE.", destructive: true },
  { name: "schedules_list", description: "List power/backup schedules for a server.", destructive: false },
  { name: "schedule_get", description: "Get one schedule with its tasks.", destructive: false },
  { name: "schedule_create", description: "Create a schedule (cron fields; tasks added separately). DESTRUCTIVE — gated by COALESCE_MCP_ALLOW_DESTRUCTIVE.", destructive: true },
  { name: "schedule_update", description: "Update a schedule's cron fields/flags. DESTRUCTIVE — gated by COALESCE_MCP_ALLOW_DESTRUCTIVE.", destructive: true },
  { name: "schedule_execute", description: "Run a schedule's tasks now. DESTRUCTIVE — gated.", destructive: true },
  { name: "schedule_delete", description: "Delete a schedule. DESTRUCTIVE — gated.", destructive: true },
  { name: "schedule_task_create", description: "Add a task to a schedule. action: command | power | backup. DESTRUCTIVE — gated by COALESCE_MCP_ALLOW_DESTRUCTIVE.", destructive: true },
  { name: "schedule_task_delete", description: "Delete a schedule task. DESTRUCTIVE — gated.", destructive: true },
  { name: "allocations_list", description: "List network allocations (IP:port bindings).", destructive: false },
  { name: "allocation_set_primary", description: "Set the primary allocation (changes connect IP:port). DESTRUCTIVE — gated.", destructive: true },
  { name: "databases_list", description: "List server databases.", destructive: false },
  { name: "database_create", description: "Create a database on the server. DESTRUCTIVE — gated by COALESCE_MCP_ALLOW_DESTRUCTIVE.", destructive: true },
  { name: "database_rotate_password", description: "Rotate a database's password (breaks existing connections). DESTRUCTIVE — gated.", destructive: true },
  { name: "database_delete", description: "Delete a database. DESTRUCTIVE — gated.", destructive: true },
  { name: "subusers_list", description: "List subusers with their permissions.", destructive: false },
  { name: "subuser_create", description: "Invite a subuser with permissions (privilege grant). DESTRUCTIVE — gated.", destructive: true },
  { name: "subuser_update", description: "Update a subuser's permissions (privilege change). DESTRUCTIVE — gated.", destructive: true },
  { name: "subuser_delete", description: "Remove a subuser's access. DESTRUCTIVE — gated.", destructive: true },
  { name: "server_rename", description: "Rename the server (panel display name). DESTRUCTIVE — gated by COALESCE_MCP_ALLOW_DESTRUCTIVE.", destructive: true },
  { name: "server_set_docker_image", description: "Change the server's docker image (changes runtime). DESTRUCTIVE — gated.", destructive: true },
  { name: "console_connect", description: "Attach live console stream for a server (wings WS). Replays recent logs.", destructive: false },
  { name: "console_read", description: "Read buffered console lines. Params: since (ms epoch), max_lines (default 200).", destructive: false },
  { name: "console_send", description: "Send a console command to the live stream. DESTRUCTIVE — gated by COALESCE_MCP_ALLOW_DESTRUCTIVE.", destructive: true },
  { name: "console_disconnect", description: "Detach the console stream for a server.", destructive: false },
];

/**
 * Parse the MCP registry out of its source. Used by the drift test to prove
 * MCP_TOOLS matches `server.ts`; never called at runtime.
 */
export function parseMcpRegistry(src: string): McpToolInfo[] {
  const out: McpToolInfo[] = [];
  // Registrations start at column 0, in either single-line or multi-line form.
  const start = /^tool\(\s*"([^"]+)"\s*,\s*"((?:[^"\\]|\\.)*)"/gm;
  const matches = [...src.matchAll(start)];
  for (let i = 0; i < matches.length; i++) {
    const m = matches[i];
    const bodyStart = m.index ?? 0;
    const bodyEnd = i + 1 < matches.length ? (matches[i + 1].index ?? src.length) : src.length;
    out.push({
      name: m[1],
      description: m[2].replace(/\s+/g, " ").trim(),
      // guard() is only consulted by destructive handlers; that is the marker.
      destructive: /guard\(\)/.test(src.slice(bodyStart, bodyEnd)),
    });
  }
  return out;
}

/** Prompt block listing what a CLI agent can call, marking gated tools. */
export function renderCatalog(tools: McpToolInfo[] = MCP_TOOLS): string {
  if (!tools.length) return "";
  const lines = tools.map(
    (t) =>
      `- ${t.name}${t.destructive ? " [BLOCKED unless the operator enabled destructive MCP access]" : ""}: ${t.description}`
  );
  return ["Coalesce MCP tools reachable from this session:", ...lines].join("\n");
}