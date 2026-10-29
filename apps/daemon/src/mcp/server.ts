#!/usr/bin/env bun
// MCP server exposing Pterodactyl capabilities to agentic providers (OpenCode, Crush, Claude Code, ...).
// Stdio transport. Endpoint reference: .agents/docs/pterodactyl-client-api.md
//
// Env:
//   COALESCE_PANEL_URL              panel base URL (required)
//   COALESCE_PTERO_KEY              ptlc_ client key (or COALESCE_CRED_REF)
//   COALESCE_CRED_REF               Windows Credential Manager target holding the key
//   COALESCE_MCP_ALLOW_DESTRUCTIVE  "1" to enable ALL remote mutations (default: blocked)
//   COALESCE_DB_PATH                SQLite path for memory tools (default coalesce.db)

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { initDb } from "../db";
import { promptMemories } from "../db/queries";
import { consumeApproval } from "../agent/approval";
import { PterodactylClient } from "../api/pterodactyl";
import { ConsoleStream } from "../api/console-ws";
import { getSecret } from "../security/secrets";

const panelUrl = (process.env.COALESCE_PANEL_URL ?? "").replace(/\/+$/, "");
if (!panelUrl) throw new Error("COALESCE_PANEL_URL required");

const key =
  process.env.COALESCE_PTERO_KEY ??
  (process.env.COALESCE_CRED_REF ? await getSecret(process.env.COALESCE_CRED_REF) : "");
if (!key) throw new Error("COALESCE_PTERO_KEY or COALESCE_CRED_REF required");

const allowDestructive = process.env.COALESCE_MCP_ALLOW_DESTRUCTIVE === "1";
const db = initDb(process.env.COALESCE_DB_PATH ?? "coalesce.db", { recover: false }); // attach-only: daemon owns schema/migrations/recovery
const client = new PterodactylClient(panelUrl, key);

const server = new McpServer({ name: "coalesce-pterodactyl", version: "2026.10-alpha" });

type Args = Record<string, unknown>;

function tool(
  name: string,
  description: string,
  inputSchema: z.ZodRawShape,
  fn: (args: Args) => Promise<string>
): void {
  server.registerTool(
    name,
    { description, inputSchema },
    async (args: Args) => {
      try {
        return { content: [{ type: "text" as const, text: await fn(args) }] };
      } catch (err) {
        return {
          content: [{ type: "text" as const, text: `error: ${err instanceof Error ? err.message : String(err)}` }],
          isError: true,
        };
      }
    }
  );
}

/** null = allowed; string = block reason. */
const runId = process.env.COALESCE_RUN_ID ?? "";
const planMode = process.env.COALESCE_PLAN_MODE === "1";
const ipcUrl = process.env.COALESCE_IPC_URL ?? "";
const turnToken = process.env.COALESCE_TURN_TOKEN ?? "";

/** Ask the daemon (which owns the operator prompt) to approve one exact call. False on any doubt. */
async function askDaemon(name: string, a: Args): Promise<boolean> {
  if (!ipcUrl || !turnToken) return false;
  try {
    const res = await fetch(`${ipcUrl}/mcp/approve`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: turnToken, tool: name, args: a }),
      signal: AbortSignal.timeout(75_000), // daemon waits 60s for the operator
    });
    return res.ok && ((await res.json()) as { approved?: boolean }).approved === true;
  } catch {
    return false;
  }
}

const guard = async (name: string, a: Args): Promise<string | null> => {
  if (planMode) return `BLOCKED: plan mode is on, so ${name} is not allowed. Describe the change as a numbered plan with a rollback note and stop.`;
  if (allowDestructive) return null;
  // Per-call approval: one-use, bound to run + server + tool + exact args (agent/approval.ts).
  const target = typeof a.uuid === "string" ? a.uuid : "";
  if (runId && target) {
    // Profiles may store the short id while the model passes the full uuid (or the reverse).
    const profile = db.query("SELECT uuid FROM servers WHERE uuid = ? OR ? LIKE uuid || '-%' OR uuid LIKE ? || '-%'").get(target, target, target) as { uuid: string } | null;
    if (profile && consumeApproval(db, profile.uuid, runId, name, a)) return null;
  }
  if (await askDaemon(name, a)) return null;
  return `BLOCKED: ${name} needs exact operator approval for this call (run ${runId || "none"}, server ${target || "none"}, these arguments) or COALESCE_MCP_ALLOW_DESTRUCTIVE=1`;
};

const uuid = z.string().describe("Pterodactyl server UUID (short or full)");

tool("list_servers", "List Pterodactyl servers visible to the API key.", { page: z.number().optional() }, async (a) =>
  JSON.stringify(await client.listServers(), null, 2)
);

tool("get_server", "Get server details: limits, node, egg, relationships.", { uuid }, async (a) =>
  JSON.stringify(await client.getServer(String(a.uuid)), null, 2)
);

tool("get_resources", "Live resource usage: CPU, memory, disk, network, state.", { uuid }, async (a) =>
  JSON.stringify(await client.getResources(String(a.uuid)), null, 2)
);

tool(
  "power",
  "Power action: start | stop | restart | kill. DESTRUCTIVE — needs exact per-call operator approval.",
  { uuid, signal: z.enum(["start", "stop", "restart", "kill"]) },
  async (a) => {
    const blocked = await guard("power", a);
    if (blocked) return blocked;
    await client.power(String(a.uuid), a.signal as "start" | "stop" | "restart" | "kill");
    return `power: ${a.signal}`;
  }
);

tool(
  "send_command",
  "Send a console command to the running server. DESTRUCTIVE — needs exact per-call operator approval.",
  { uuid, command: z.string() },
  async (a) => {
    const blocked = await guard("send_command", a);
    if (blocked) return blocked;
    await client.sendCommand(String(a.uuid), String(a.command));
    return `sent: ${a.command}`;
  }
);

tool(
  "files_list",
  "List a directory on the server.",
  { uuid, directory: z.string().default("/") },
  async (a) =>
    JSON.stringify(await client.listFiles(String(a.uuid), String(a.directory ?? "/")), null, 2)
);

tool(
  "file_read",
  "Read a file's contents (config, plugin config, logs).",
  { uuid, path: z.string() },
  async (a) => await client.readFile(String(a.uuid), String(a.path))
);

tool(
  "file_write",
  "Write/overwrite a file on the server. DESTRUCTIVE — needs exact per-call operator approval.",
  { uuid, path: z.string(), content: z.string() },
  async (a) => {
    const blocked = await guard("file_write", a);
    if (blocked) return blocked;
    await client.writeFile(String(a.uuid), String(a.path), String(a.content));
    return `wrote ${a.path}`;
  }
);

tool(
  "file_download",
  "Get a signed one-time download URL for a file.",
  { uuid, path: z.string() },
  async (a) => await client.downloadFile(String(a.uuid), String(a.path))
);

tool(
  "memory_write",
  "Persist a note into Coalesce server memory (bugfix | anomaly | context) for future agent sessions.",
  {
    uuid: z.string(),
    kind: z.enum(["bugfix", "anomaly", "context"]),
    content: z.string(),
  },
  async (a) => {
    db.query(
      "INSERT INTO server_memories (server_uuid, kind, content, created_at) VALUES (?, ?, ?, ?)"
    ).run(String(a.uuid), String(a.kind), String(a.content), new Date().toISOString());
    return `memory saved (${a.kind})`;
  }
);

tool(
  "memory_read",
  "Read persisted Coalesce memories for a server (past bugfixes, anomalies, context).",
  { uuid },
  async (a) => {
    const rows = promptMemories(db, String(a.uuid), 10, 40).map((m) => ({
      kind: m.kind,
      content: m.content,
      created_at: m.createdAt,
    }));
    return rows.length ? JSON.stringify(rows, null, 2) : "(no memories)";
  }
);

// --- Audit gap closure (.agents/docs/mcp-audit.md) ---

tool(
  "files_rename",
  "Rename/move files on the server. DESTRUCTIVE — needs exact per-call operator approval.",
  { uuid, root: z.string(), files: z.array(z.object({ from: z.string(), to: z.string() })) },
  async (a) => {
    const files = a.files as { from: string; to: string }[];
    const blocked = await guard("files_rename", a);
    if (blocked) return blocked;
    await client.renameFiles(String(a.uuid), String(a.root), files);
    return `renamed ${files.length} entries`;
  }
);

tool(
  "files_copy",
  "Copy a file on the server. DESTRUCTIVE — needs exact per-call operator approval.",
  { uuid, root: z.string(), source: z.string() },
  async (a) => {
    const blocked = await guard("files_copy", a);
    if (blocked) return blocked;
    await client.copyFile(String(a.uuid), String(a.root), String(a.source));
    return `copied ${a.source}`;
  }
);

tool(
  "files_compress",
  "Archive files into a tar.gz on the server. DESTRUCTIVE — needs exact per-call operator approval.",
  { uuid, root: z.string(), files: z.array(z.string()) },
  async (a) => {
    const files = a.files as string[];
    const blocked = await guard("files_compress", a);
    if (blocked) return blocked;
    await client.compressFiles(String(a.uuid), String(a.root), files);
    return `compressed ${files.length} files`;
  }
);

tool(
  "files_decompress",
  "Extract an archive on the server. DESTRUCTIVE — needs exact per-call operator approval.",
  { uuid, root: z.string(), file: z.string() },
  async (a) => {
    const blocked = await guard("files_decompress", a);
    if (blocked) return blocked;
    await client.decompressFile(String(a.uuid), String(a.root), String(a.file));
    return `decompressed ${a.file}`;
  }
);

tool(
  "files_delete",
  "Delete files on the server. DESTRUCTIVE — needs exact per-call operator approval.",
  { uuid, root: z.string(), files: z.array(z.string()) },
  async (a) => {
    const blocked = await guard("files_delete", a);
    if (blocked) return blocked;
    const files = a.files as string[];
    await client.deleteFiles(String(a.uuid), String(a.root), files);
    return `deleted ${files.length} files`;
  }
);

tool(
  "files_create_folder",
  "Create a folder on the server. DESTRUCTIVE — needs exact per-call operator approval.",
  { uuid, root: z.string(), name: z.string() },
  async (a) => {
    const blocked = await guard("files_create_folder", a);
    if (blocked) return blocked;
    await client.createFolder(String(a.uuid), String(a.root), String(a.name));
    return `created ${a.name}`;
  }
);

tool(
  "files_pull",
  "Download a remote URL to a directory on the server. DESTRUCTIVE — gated.",
  { uuid, url: z.string(), directory: z.string() },
  async (a) => {
    const blocked = await guard("files_pull", a);
    if (blocked) return blocked;
    await client.pullFile(String(a.uuid), String(a.url), String(a.directory));
    return `pulled ${a.url}`;
  }
);

tool(
  "get_activity",
  "Per-server activity/audit log from the panel.",
  { uuid, page: z.number().optional() },
  async (a) =>
    JSON.stringify(await client.getActivity(String(a.uuid), Number(a.page ?? 1)), null, 2)
);

tool(
  "backups_list",
  "List backups for a server.",
  { uuid, page: z.number().optional() },
  async (a) => JSON.stringify(await client.listBackups(String(a.uuid), Number(a.page ?? 1)), null, 2)
);

tool(
  "backup_create",
  "Create a backup. DESTRUCTIVE — needs exact per-call operator approval.",
  { uuid, name: z.string().optional() },
  async (a) => {
    const blocked = await guard("backup_create", a);
    if (blocked) return blocked;
    await client.createBackup(String(a.uuid), a.name ? String(a.name) : undefined);
    return "backup started";
  }
);

tool(
  "backup_download_url",
  "Signed one-time download URL for a backup.",
  { uuid, backup_id: z.string() },
  async (a) => await client.backupDownloadUrl(String(a.uuid), String(a.backup_id))
);

tool(
  "backup_lock",
  "Toggle lock on a backup. DESTRUCTIVE — needs exact per-call operator approval.",
  { uuid, backup_id: z.string() },
  async (a) => {
    const blocked = await guard("backup_lock", a);
    if (blocked) return blocked;
    await client.toggleBackupLock(String(a.uuid), String(a.backup_id));
    return "lock toggled";
  }
);

tool(
  "backup_restore",
  "Restore a backup. DESTRUCTIVE — needs exact per-call operator approval.",
  { uuid, backup_id: z.string(), truncate: z.boolean().optional() },
  async (a) => {
    const blocked = await guard("backup_restore", a);
    if (blocked) return blocked;
    await client.restoreBackup(String(a.uuid), String(a.backup_id), a.truncate === true);
    return "restore started";
  }
);

tool(
  "backup_delete",
  "Delete a backup. DESTRUCTIVE — needs exact per-call operator approval.",
  { uuid, backup_id: z.string() },
  async (a) => {
    const blocked = await guard("backup_delete", a);
    if (blocked) return blocked;
    await client.deleteBackup(String(a.uuid), String(a.backup_id));
    return "backup deleted";
  }
);

tool(
  "startup_variables_list",
  "List egg startup variables (server config env).",
  { uuid },
  async (a) => JSON.stringify(await client.listStartupVariables(String(a.uuid)), null, 2)
);

tool(
  "startup_variable_update",
  "Update a startup variable (e.g. JVM flags, memory). DESTRUCTIVE — needs exact per-call operator approval.",
  { uuid, key: z.string(), value: z.string() },
  async (a) => {
    const blocked = await guard("startup_variable_update", a);
    if (blocked) return blocked;
    await client.updateStartupVariable(String(a.uuid), String(a.key), String(a.value));
    return `${a.key} updated`;
  }
);

// --- Full client-scope coverage (admin excluded) ---

tool(
  "files_chmod",
  "Change file permissions. DESTRUCTIVE — needs exact per-call operator approval.",
  { uuid, root: z.string(), files: z.array(z.object({ file: z.string(), mode: z.string() })) },
  async (a) => {
    const blocked = await guard("files_chmod", a);
    if (blocked) return blocked;
    const files = a.files as { file: string; mode: string }[];
    await client.chmodFiles(String(a.uuid), String(a.root), files);
    return `chmod applied to ${files.length} files`;
  }
);

const cronFields = {
  name: z.string(),
  minute: z.string(),
  hour: z.string(),
  day_of_month: z.string(),
  month: z.string(),
  day_of_week: z.string(),
  is_active: z.boolean().optional(),
  only_when_online: z.boolean().optional(),
};

tool("schedules_list", "List power/backup schedules for a server.", { uuid }, async (a) =>
  JSON.stringify(await client.listSchedules(String(a.uuid)), null, 2)
);

tool(
  "schedule_get",
  "Get one schedule with its tasks.",
  { uuid, schedule_id: z.number() },
  async (a) => JSON.stringify(await client.getSchedule(String(a.uuid), Number(a.schedule_id)), null, 2)
);

tool(
  "schedule_create",
  "Create a schedule (cron fields; tasks added separately). DESTRUCTIVE — needs exact per-call operator approval.",
  { uuid, ...cronFields },
  async (a) => {
    const { uuid: _u, ...body } = a as Record<string, unknown>;
    const blocked = await guard("schedule_create", a);
    if (blocked) return blocked;
    return JSON.stringify(await client.createSchedule(String(a.uuid), body), null, 2);
  }
);

tool(
  "schedule_update",
  "Update a schedule's cron fields/flags. DESTRUCTIVE — needs exact per-call operator approval.",
  { uuid, schedule_id: z.number(), ...cronFields },
  async (a) => {
    const { uuid: _u, schedule_id, ...body } = a as Record<string, unknown>;
    const blocked = await guard("schedule_update", a);
    if (blocked) return blocked;
    return JSON.stringify(await client.updateSchedule(String(a.uuid), Number(schedule_id), body), null, 2);
  }
);

tool(
  "schedule_execute",
  "Run a schedule's tasks now. DESTRUCTIVE — gated.",
  { uuid, schedule_id: z.number() },
  async (a) => {
    const blocked = await guard("schedule_execute", a);
    if (blocked) return blocked;
    await client.executeSchedule(String(a.uuid), Number(a.schedule_id));
    return "schedule executing";
  }
);

tool(
  "schedule_delete",
  "Delete a schedule. DESTRUCTIVE — gated.",
  { uuid, schedule_id: z.number() },
  async (a) => {
    const blocked = await guard("schedule_delete", a);
    if (blocked) return blocked;
    await client.deleteSchedule(String(a.uuid), Number(a.schedule_id));
    return "schedule deleted";
  }
);

tool(
  "schedule_task_create",
  "Add a task to a schedule. action: command | power | backup. DESTRUCTIVE — needs exact per-call operator approval.",
  {
    uuid,
    schedule_id: z.number(),
    action: z.enum(["command", "power", "backup"]),
    payload: z.string(),
    time_offset: z.number().optional(),
  },
  async (a) => {
    const blocked = await guard("schedule_task_create", a);
    if (blocked) return blocked;
    await client.createScheduleTask(String(a.uuid), Number(a.schedule_id), {
      action: a.action,
      payload: String(a.payload),
      ...(a.time_offset !== undefined ? { time_offset: a.time_offset } : {}),
    });
    return "task created";
  }
);

tool(
  "schedule_task_delete",
  "Delete a schedule task. DESTRUCTIVE — gated.",
  { uuid, schedule_id: z.number(), task_id: z.number() },
  async (a) => {
    const blocked = await guard("schedule_task_delete", a);
    if (blocked) return blocked;
    await client.deleteScheduleTask(String(a.uuid), Number(a.schedule_id), Number(a.task_id));
    return "task deleted";
  }
);

tool("allocations_list", "List network allocations (IP:port bindings).", { uuid }, async (a) =>
  JSON.stringify(await client.listAllocations(String(a.uuid)), null, 2)
);

tool(
  "allocation_set_primary",
  "Set the primary allocation (changes connect IP:port). DESTRUCTIVE — gated.",
  { uuid, allocation_id: z.number() },
  async (a) => {
    const blocked = await guard("allocation_set_primary", a);
    if (blocked) return blocked;
    await client.setPrimaryAllocation(String(a.uuid), Number(a.allocation_id));
    return "primary allocation set";
  }
);

tool("databases_list", "List server databases.", { uuid }, async (a) =>
  JSON.stringify(await client.listDatabases(String(a.uuid)), null, 2)
);

tool(
  "database_create",
  "Create a database on the server. DESTRUCTIVE — needs exact per-call operator approval.",
  { uuid, database: z.string(), remote: z.string().default("%") },
  async (a) => {
    const blocked = await guard("database_create", a);
    if (blocked) return blocked;
    await client.createDatabase(String(a.uuid), String(a.database), String(a.remote ?? "%"));
    return `database ${a.database} created`;
  }
);

tool(
  "database_rotate_password",
  "Rotate a database's password (breaks existing connections). DESTRUCTIVE — gated.",
  { uuid, database_id: z.number() },
  async (a) => {
    const blocked = await guard("database_rotate_password", a);
    if (blocked) return blocked;
    await client.rotateDatabasePassword(String(a.uuid), Number(a.database_id));
    return "password rotated";
  }
);

tool(
  "database_delete",
  "Delete a database. DESTRUCTIVE — gated.",
  { uuid, database_id: z.number() },
  async (a) => {
    const blocked = await guard("database_delete", a);
    if (blocked) return blocked;
    await client.deleteDatabase(String(a.uuid), Number(a.database_id));
    return "database deleted";
  }
);

tool("subusers_list", "List subusers with their permissions.", { uuid }, async (a) =>
  JSON.stringify(await client.listSubusers(String(a.uuid)), null, 2)
);

tool(
  "subuser_create",
  "Invite a subuser with permissions (privilege grant). DESTRUCTIVE — gated.",
  { uuid, email: z.string(), permissions: z.array(z.string()) },
  async (a) => {
    const blocked = await guard("subuser_create", a);
    if (blocked) return blocked;
    await client.createSubuser(String(a.uuid), String(a.email), a.permissions as string[]);
    return `invite sent to ${a.email}`;
  }
);

tool(
  "subuser_update",
  "Update a subuser's permissions (privilege change). DESTRUCTIVE — gated.",
  { uuid, user_uuid: z.string(), permissions: z.array(z.string()) },
  async (a) => {
    const blocked = await guard("subuser_update", a);
    if (blocked) return blocked;
    await client.updateSubuser(String(a.uuid), String(a.user_uuid), a.permissions as string[]);
    return "permissions updated";
  }
);

tool(
  "subuser_delete",
  "Remove a subuser's access. DESTRUCTIVE — gated.",
  { uuid, user_uuid: z.string() },
  async (a) => {
    const blocked = await guard("subuser_delete", a);
    if (blocked) return blocked;
    await client.deleteSubuser(String(a.uuid), String(a.user_uuid));
    return "subuser removed";
  }
);

tool(
  "server_rename",
  "Rename the server (panel display name). DESTRUCTIVE — needs exact per-call operator approval.",
  { uuid, name: z.string() },
  async (a) => {
    const blocked = await guard("server_rename", a);
    if (blocked) return blocked;
    await client.renameServer(String(a.uuid), String(a.name));
    return `renamed to ${a.name}`;
  }
);

tool(
  "server_set_docker_image",
  "Change the server's docker image (changes runtime). DESTRUCTIVE — gated.",
  { uuid, docker_image: z.string() },
  async (a) => {
    const blocked = await guard("server_set_docker_image", a);
    if (blocked) return blocked;
    await client.setDockerImage(String(a.uuid), String(a.docker_image));
    return `docker image set: ${a.docker_image}`;
  }
);

// --- Console (wings WebSocket via ring buffer) ---

const consoles = new Map<string, { stream: ConsoleStream; buffer: { ts: number; line: string }[] }>();
const MAX_BUFFER = 2000;

tool(
  "console_connect",
  "Attach live console stream for a server (wings WS). Replays recent logs.",
  { uuid },
  async (a) => {
    const uuid = String(a.uuid);
    if (consoles.has(uuid)) return "already connected";
    const entry = { stream: null as unknown as ConsoleStream, buffer: [] as { ts: number; line: string }[] };
    entry.stream = new ConsoleStream(client, uuid, {
      onLine: (line) => {
        entry.buffer.push({ ts: Date.now(), line });
        if (entry.buffer.length > MAX_BUFFER) entry.buffer.shift();
      },
    });
    await entry.stream.start();
    entry.stream.requestLogs();
    consoles.set(uuid, entry);
    return "connected";
  }
);

tool(
  "console_read",
  "Read buffered console lines. Params: since (ms epoch), max_lines (default 200).",
  { uuid, since: z.number().optional(), max_lines: z.number().optional() },
  async (a) => {
    const entry = consoles.get(String(a.uuid));
    if (!entry) return "not connected — call console_connect first";
    const since = Number(a.since ?? 0);
    const max = Math.min(Number(a.max_lines ?? 200), MAX_BUFFER);
    const lines = entry.buffer.filter((e) => e.ts > since).slice(-max);
    return lines.length ? lines.map((e) => e.line).join("\n") : "(no new lines)";
  }
);

tool(
  "console_send",
  "Send a console command to the live stream. DESTRUCTIVE — needs exact per-call operator approval.",
  { uuid, command: z.string() },
  async (a) => {
    const blocked = await guard("console_send", a);
    if (blocked) return blocked;
    const entry = consoles.get(String(a.uuid));
    if (!entry) return "not connected — call console_connect first";
    entry.stream.sendCommand(String(a.command));
    return `sent: ${a.command}`;
  }
);

tool(
  "console_disconnect",
  "Detach the console stream for a server.",
  { uuid },
  async (a) => {
    const entry = consoles.get(String(a.uuid));
    if (!entry) return "not connected";
    entry.stream.stop();
    consoles.delete(String(a.uuid));
    return "disconnected";
  }
);

await server.connect(new StdioServerTransport());
