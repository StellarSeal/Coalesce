#!/usr/bin/env bun
import { databasePath } from "../paths";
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
import { initDataEncryption } from "../security/envelope";
import { initDb } from "../db";
import { addMemory, promptMemories, resolveServer } from "../db/queries";
import type { MemoryKind } from "@coalesce/shared";
import { consumeApproval } from "../agent/approval";
import { ensureWorkspace, readServerFile } from "../workspace";
import { ConsoleStream } from "../api/console-ws";
import { ConsoleCapture } from "./console-capture";
import { scanSkills, skillsCatalog, loadSkillBody } from "../skills";
import { redact } from "../security/redact";
import { getSecret } from "../security/secrets";
import { matchesServerScope, filterServerListResponse } from "./scope";
import { createPanelClientResolver } from "./client-resolver";
import { getKnowledgeDocument, listKnowledgeDocuments, searchKnowledge, upsertKnowledgeDocument } from "../knowledge/bank";
import { getSftpConfig } from "../db/queries";
import { connectSftp } from "../sftp/client";
import { downloadRemoteFile, listRemoteDir, readRemoteFileBounded, tailRemoteFile, uploadRemoteFileStaged } from "../sftp/transfer";
import { isAbsolute, relative, resolve } from "node:path";
import type { KnowledgeClassification, KnowledgeFormat, KnowledgeScope, KnowledgeStatus } from "@coalesce/shared";
import daemonPkg from "../../package.json";

const panelUrl = (process.env.COALESCE_PANEL_URL ?? "").replace(/\/+$/, "");
const envKey = process.env.COALESCE_PTERO_KEY ?? "";
const envCredRef = process.env.COALESCE_CRED_REF ?? "";
const fallback = panelUrl && (envKey || envCredRef)
  ? { panelUrl, key: envKey || undefined, credRef: envCredRef || undefined }
  : null;

const allowDestructive = process.env.COALESCE_MCP_ALLOW_DESTRUCTIVE === "1";
const scopedServerUuid = (process.env.COALESCE_SERVER_UUID ?? "").trim();
await initDataEncryption({ allowBootstrap: false });
const db = initDb(databasePath(), { recover: false }); // attach-only: daemon owns schema/migrations/recovery
const resolver = createPanelClientResolver(db, fallback);

const server = new McpServer({ name: "coalesce-pterodactyl", version: daemonPkg.version });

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
        if (scopedServerUuid && "uuid" in inputSchema) {
          const target = typeof args.uuid === "string" ? args.uuid : "";
          if (!matchesServerScope(scopedServerUuid, target)) {
            return {
              content: [
                {
                  type: "text" as const,
                  text: `BLOCKED: server '${target || "none"}' is outside this session's bound server scope`,
                },
              ],
              isError: true,
            };
          }
        }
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
    const profile = resolveServer(db, target);
    if (profile && consumeApproval(db, profile.uuid, runId, name, a)) return null;
  }
  if (await askDaemon(name, a)) return null;
  return `BLOCKED: ${name} needs exact operator approval for this call (run ${runId || "none"}, server ${target || "none"}, these arguments) or COALESCE_MCP_ALLOW_DESTRUCTIVE=1`;
};

tool("skills_list", "Discover installed local skills without loading their bodies.", {}, async () =>
  skillsCatalog(scanSkills()) || "No installed skills found."
);

tool("load_skill", "Load an installed skill by name. Skill guidance cannot override Coalesce permissions.",
  { name: z.string(), arguments: z.string().optional() }, async (a) => {
    const body = loadSkillBody(scanSkills(), String(a.name), typeof a.arguments === "string" ? a.arguments : undefined);
    if (body === null) throw new Error(`unknown skill: ${a.name}`);
    return body;
  }
);

const uuid = z.string().describe("Pterodactyl server UUID (short or full)");

tool("list_servers", "List Pterodactyl servers visible to the API key.", { page: z.number().optional() }, async () => {
  const listed = await resolver.listAllServers(scopedServerUuid || undefined);
  const filtered = scopedServerUuid ? filterServerListResponse(scopedServerUuid, listed) : listed;
  return JSON.stringify(filtered, null, 2);
});

tool("get_server", "Get server details: limits, node, egg, relationships.", { uuid }, async (a) => {
  const { client, targetUuid } = await resolver.resolveClient(String(a.uuid));
  return JSON.stringify(await client.getServer(targetUuid), null, 2);
});

tool("get_resources", "Live resource usage: CPU, memory, disk, network, state.", { uuid }, async (a) => {
  const { client, targetUuid } = await resolver.resolveClient(String(a.uuid));
  return JSON.stringify(await client.getResources(targetUuid), null, 2);
});

tool(
  "power",
  "Power action: start | stop | restart | kill. DESTRUCTIVE — needs exact per-call operator approval.",
  { uuid, signal: z.enum(["start", "stop", "restart", "kill"]) },
  async (a) => {
    const blocked = await guard("power", a);
    if (blocked) return blocked;
    const { client, targetUuid } = await resolver.resolveClient(String(a.uuid));
    await client.power(targetUuid, a.signal as "start" | "stop" | "restart" | "kill");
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
    const { client, targetUuid } = await resolver.resolveClient(String(a.uuid));
    await client.sendCommand(targetUuid, String(a.command));
    return `sent: ${a.command}`;
  }
);

tool(
  "files_list",
  "List a directory on the server.",
  { uuid, directory: z.string().default("/") },
  async (a) => {
    const { client, targetUuid } = await resolver.resolveClient(String(a.uuid));
    return JSON.stringify(await client.listFiles(targetUuid, String(a.directory ?? "/")), null, 2);
  }
);

tool(
  "file_read",
  "Read a file's contents (config, plugin config, logs).",
  { uuid, path: z.string(), start: z.number().int().positive().optional(), count: z.number().int().positive().max(400).optional(), search: z.string().optional() },
  async (a) => {
    const { client, profile, targetUuid } = await resolver.resolveClient(String(a.uuid));
    const wsKey = profile?.uuid ?? String(a.uuid);
    return await readServerFile(client, targetUuid, () => ensureWorkspace(db, wsKey), String(a.path), a);
  }
);

tool(
  "file_write",
  "Write/overwrite a file on the server. DESTRUCTIVE — needs exact per-call operator approval.",
  { uuid, path: z.string(), content: z.string() },
  async (a) => {
    const blocked = await guard("file_write", a);
    if (blocked) return blocked;
    const { client, targetUuid } = await resolver.resolveClient(String(a.uuid));
    await client.writeFile(targetUuid, String(a.path), String(a.content));
    return `wrote ${a.path}`;
  }
);

tool(
  "file_download",
  "Get a signed one-time download URL for a file.",
  { uuid, path: z.string() },
  async (a) => {
    const { client, targetUuid } = await resolver.resolveClient(String(a.uuid));
    return await client.downloadFile(targetUuid, String(a.path));
  }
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
    addMemory(db, String(a.uuid), String(a.kind) as MemoryKind, String(a.content));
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
    const { client, targetUuid } = await resolver.resolveClient(String(a.uuid));
    await client.renameFiles(targetUuid, String(a.root), files);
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
    const { client, targetUuid } = await resolver.resolveClient(String(a.uuid));
    await client.copyFile(targetUuid, String(a.root), String(a.source));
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
    const { client, targetUuid } = await resolver.resolveClient(String(a.uuid));
    await client.compressFiles(targetUuid, String(a.root), files);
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
    const { client, targetUuid } = await resolver.resolveClient(String(a.uuid));
    await client.decompressFile(targetUuid, String(a.root), String(a.file));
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
    const { client, targetUuid } = await resolver.resolveClient(String(a.uuid));
    await client.deleteFiles(targetUuid, String(a.root), files);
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
    const { client, targetUuid } = await resolver.resolveClient(String(a.uuid));
    await client.createFolder(targetUuid, String(a.root), String(a.name));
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
    const { client, targetUuid } = await resolver.resolveClient(String(a.uuid));
    await client.pullFile(targetUuid, String(a.url), String(a.directory));
    return `pulled ${a.url}`;
  }
);

tool(
  "get_activity",
  "Per-server activity/audit log from the panel.",
  { uuid, page: z.number().optional() },
  async (a) => {
    const { client, targetUuid } = await resolver.resolveClient(String(a.uuid));
    return JSON.stringify(await client.getActivity(targetUuid, Number(a.page ?? 1)), null, 2);
  }
);

tool(
  "backups_list",
  "List backups for a server.",
  { uuid, page: z.number().optional() },
  async (a) => {
    const { client, targetUuid } = await resolver.resolveClient(String(a.uuid));
    return JSON.stringify(await client.listBackups(targetUuid, Number(a.page ?? 1)), null, 2);
  }
);

tool(
  "backup_create",
  "Create a backup. DESTRUCTIVE — needs exact per-call operator approval.",
  { uuid, name: z.string().optional() },
  async (a) => {
    const blocked = await guard("backup_create", a);
    if (blocked) return blocked;
    const { client, targetUuid } = await resolver.resolveClient(String(a.uuid));
    await client.createBackup(targetUuid, a.name ? String(a.name) : undefined);
    return "backup started";
  }
);

tool(
  "backup_download_url",
  "Signed one-time download URL for a backup.",
  { uuid, backup_id: z.string() },
  async (a) => {
    const { client, targetUuid } = await resolver.resolveClient(String(a.uuid));
    return await client.backupDownloadUrl(targetUuid, String(a.backup_id));
  }
);

tool(
  "backup_lock",
  "Toggle lock on a backup. DESTRUCTIVE — needs exact per-call operator approval.",
  { uuid, backup_id: z.string() },
  async (a) => {
    const blocked = await guard("backup_lock", a);
    if (blocked) return blocked;
    const { client, targetUuid } = await resolver.resolveClient(String(a.uuid));
    await client.toggleBackupLock(targetUuid, String(a.backup_id));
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
    const { client, targetUuid } = await resolver.resolveClient(String(a.uuid));
    await client.restoreBackup(targetUuid, String(a.backup_id), a.truncate === true);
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
    const { client, targetUuid } = await resolver.resolveClient(String(a.uuid));
    await client.deleteBackup(targetUuid, String(a.backup_id));
    return "backup deleted";
  }
);

tool(
  "startup_variables_list",
  "List egg startup variables (server config env).",
  { uuid },
  async (a) => {
    const { client, targetUuid } = await resolver.resolveClient(String(a.uuid));
    return JSON.stringify(await client.listStartupVariables(targetUuid), null, 2);
  }
);

tool(
  "startup_variable_update",
  "Update a startup variable (e.g. JVM flags, memory). DESTRUCTIVE — needs exact per-call operator approval.",
  { uuid, key: z.string(), value: z.string() },
  async (a) => {
    const blocked = await guard("startup_variable_update", a);
    if (blocked) return blocked;
    const { client, targetUuid } = await resolver.resolveClient(String(a.uuid));
    await client.updateStartupVariable(targetUuid, String(a.key), String(a.value));
    return `${a.key} updated`;
  }
);

// --- Full client-scope coverage (admin excluded) ---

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

tool("schedules_list", "List power/backup schedules for a server.", { uuid }, async (a) => {
  const { client, targetUuid } = await resolver.resolveClient(String(a.uuid));
  return JSON.stringify(await client.listSchedules(targetUuid), null, 2);
});

tool(
  "schedule_get",
  "Get one schedule with its tasks.",
  { uuid, schedule_id: z.number() },
  async (a) => {
    const { client, targetUuid } = await resolver.resolveClient(String(a.uuid));
    return JSON.stringify(await client.getSchedule(targetUuid, Number(a.schedule_id)), null, 2);
  }
);

tool(
  "schedule_create",
  "Create a schedule (cron fields; tasks added separately). DESTRUCTIVE — needs exact per-call operator approval.",
  { uuid, ...cronFields },
  async (a) => {
    const { uuid: _u, ...body } = a as Record<string, unknown>;
    const blocked = await guard("schedule_create", a);
    if (blocked) return blocked;
    const { client, targetUuid } = await resolver.resolveClient(String(a.uuid));
    return JSON.stringify(await client.createSchedule(targetUuid, body), null, 2);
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
    const { client, targetUuid } = await resolver.resolveClient(String(a.uuid));
    return JSON.stringify(await client.updateSchedule(targetUuid, Number(schedule_id), body), null, 2);
  }
);

tool(
  "schedule_execute",
  "Run a schedule's tasks now. DESTRUCTIVE — gated.",
  { uuid, schedule_id: z.number() },
  async (a) => {
    const blocked = await guard("schedule_execute", a);
    if (blocked) return blocked;
    const { client, targetUuid } = await resolver.resolveClient(String(a.uuid));
    await client.executeSchedule(targetUuid, Number(a.schedule_id));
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
    const { client, targetUuid } = await resolver.resolveClient(String(a.uuid));
    await client.deleteSchedule(targetUuid, Number(a.schedule_id));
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
    const { client, targetUuid } = await resolver.resolveClient(String(a.uuid));
    await client.createScheduleTask(targetUuid, Number(a.schedule_id), {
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
    const { client, targetUuid } = await resolver.resolveClient(String(a.uuid));
    await client.deleteScheduleTask(targetUuid, Number(a.schedule_id), Number(a.task_id));
    return "task deleted";
  }
);

tool("allocations_list", "List network allocations (IP:port bindings).", { uuid }, async (a) => {
  const { client, targetUuid } = await resolver.resolveClient(String(a.uuid));
  return JSON.stringify(await client.listAllocations(targetUuid), null, 2);
});

tool(
  "allocation_set_primary",
  "Set the primary allocation (changes connect IP:port). DESTRUCTIVE — gated.",
  { uuid, allocation_id: z.number() },
  async (a) => {
    const blocked = await guard("allocation_set_primary", a);
    if (blocked) return blocked;
    const { client, targetUuid } = await resolver.resolveClient(String(a.uuid));
    await client.setPrimaryAllocation(targetUuid, Number(a.allocation_id));
    return "primary allocation set";
  }
);

tool("databases_list", "List server databases.", { uuid }, async (a) => {
  const { client, targetUuid } = await resolver.resolveClient(String(a.uuid));
  return JSON.stringify(await client.listDatabases(targetUuid), null, 2);
});

tool(
  "database_create",
  "Create a database on the server. DESTRUCTIVE — needs exact per-call operator approval.",
  { uuid, database: z.string(), remote: z.string().default("%") },
  async (a) => {
    const blocked = await guard("database_create", a);
    if (blocked) return blocked;
    const { client, targetUuid } = await resolver.resolveClient(String(a.uuid));
    await client.createDatabase(targetUuid, String(a.database), String(a.remote ?? "%"));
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
    const { client, targetUuid } = await resolver.resolveClient(String(a.uuid));
    await client.rotateDatabasePassword(targetUuid, Number(a.database_id));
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
    const { client, targetUuid } = await resolver.resolveClient(String(a.uuid));
    await client.deleteDatabase(targetUuid, Number(a.database_id));
    return "database deleted";
  }
);

tool(
  "server_rename",
  "Rename the server (panel display name). DESTRUCTIVE — needs exact per-call operator approval.",
  { uuid, name: z.string() },
  async (a) => {
    const blocked = await guard("server_rename", a);
    if (blocked) return blocked;
    const { client, targetUuid } = await resolver.resolveClient(String(a.uuid));
    await client.renameServer(targetUuid, String(a.name));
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
    const { client, targetUuid } = await resolver.resolveClient(String(a.uuid));
    await client.setDockerImage(targetUuid, String(a.docker_image));
    return `docker image set: ${a.docker_image}`;
  }
);

// --- Console (wings WebSocket via ring buffer) ---

const consoles = new Map<string, { stream: ConsoleStream; capture: ConsoleCapture; buffer: { ts: number; line: string }[] }>();
const MAX_BUFFER = 2000;

tool(
  "console_connect",
  "Attach live console stream for a server (wings WS). Replays recent logs.",
  { uuid },
  async (a) => {
    const rawUuid = String(a.uuid);
    if (consoles.has(rawUuid)) return "already connected";
    const { client, targetUuid } = await resolver.resolveClient(rawUuid);
    const entry = { stream: null as unknown as ConsoleStream, capture: new ConsoleCapture(), buffer: [] as { ts: number; line: string }[] };
    entry.stream = new ConsoleStream(client, targetUuid, {
      onLine: (line) => {
        entry.capture.push(line);
        entry.buffer.push({ ts: Date.now(), line: line.slice(0, 4096) });
        if (entry.buffer.length > MAX_BUFFER) entry.buffer.shift();
      },
    });
    try {
      await entry.stream.start();
      entry.stream.requestLogs();
    } catch (error) {
      entry.stream.stop();
      throw error;
    }
    consoles.set(rawUuid, entry);
    return "connected";
  }
);

tool(
  "console_read",
  "Read buffered console lines. Params: since (ms epoch), max_lines (default 200).",
  { uuid, since: z.number().int().nonnegative().safe().optional(), max_lines: z.number().int().min(1).max(MAX_BUFFER).optional() },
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
  "Send a console command and return the earliest observed output within 1500ms (up to 200 lines / 32000 characters). Output may include unrelated logs; this is not command completion. Do not poll console_read repeatedly. DESTRUCTIVE — needs exact per-call operator approval.",
  { uuid, command: z.string() },
  async (a) => {
    const blocked = await guard("console_send", a);
    if (blocked) return blocked;
    const entry = consoles.get(String(a.uuid));
    if (!entry) return "not connected — call console_connect first";
    const output = await entry.capture.send(() => entry.stream.sendCommand(String(a.command)));
    return JSON.stringify({ sent: String(a.command), ...output, note: "Bounded observation only, not command completion. Unrelated logs may be included. Do not repeatedly poll console_read." });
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

// --- Knowledge Bank & Native SFTP ---

function resolveInsideWorkspace(serverUuid: string, relPath: string): string {
  const ws = ensureWorkspace(db, serverUuid);
  const root = resolve(ws.root);
  const target = resolve(root, relPath);
  const rel = relative(root, target);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) {
    throw new Error(`path escapes server workspace: '${relPath}'`);
  }
  return target;
}

async function withServerSftp<T>(
  rawUuid: string,
  opts: { allowWrite?: boolean },
  fn: (session: Awaited<ReturnType<typeof connectSftp>>, serverUuid: string) => Promise<T>
): Promise<T> {
  const profile = resolveServer(db, rawUuid);
  if (!profile) throw new Error(`unknown server: '${rawUuid}'`);
  const cfg = getSftpConfig(db, profile.uuid);
  if (!cfg) throw new Error(`SFTP is not configured for server '${profile.name}'`);
  if (opts.allowWrite && cfg.readOnly) {
    throw new Error(`SFTP connection for server '${profile.name}' is read-only`);
  }
  const password = await getSecret(cfg.credentialsRef);
  if (!password) {
    throw new Error(`missing SFTP password credential for server '${profile.name}' (ref: ${cfg.credentialsRef})`);
  }
  const session = await connectSftp({
    db,
    host: cfg.host,
    port: cfg.port,
    username: cfg.username,
    password,
    readOnly: !opts.allowWrite,
  });
  try {
    return await fn(session, profile.uuid);
  } finally {
    session.close();
  }
}

tool(
  "knowledge_search",
  "Search a server's knowledge bank using FTS5 BM25 ranking. Excludes candidates and sensitive local docs by default.",
  {
    uuid,
    query: z.string(),
    scope: z.string().optional(),
    include_candidates: z.boolean().optional(),
    max_results: z.number().int().min(1).max(50).optional(),
    max_chars: z.number().int().min(200).max(40000).optional(),
  },
  async (a) => {
    const profile = resolveServer(db, String(a.uuid));
    if (!profile) throw new Error(`unknown server: '${a.uuid}'`);
    const hits = searchKnowledge(db, profile.uuid, String(a.query), {
      scope: typeof a.scope === "string" ? (a.scope as KnowledgeScope) : undefined,
      includeCandidates: a.include_candidates === true,
      includeSensitive: false,
      maxResults: typeof a.max_results === "number" ? a.max_results : undefined,
      maxChars: typeof a.max_chars === "number" ? a.max_chars : undefined,
    });
    return hits.length ? JSON.stringify(hits, null, 2) : "(no matching knowledge)";
  }
);

tool(
  "knowledge_read",
  "Read a knowledge document by ID or relative path. Sensitive local docs are withheld.",
  { uuid, doc: z.string() },
  async (a) => {
    const profile = resolveServer(db, String(a.uuid));
    if (!profile) throw new Error(`unknown server: '${a.uuid}'`);
    const doc = getKnowledgeDocument(db, profile.uuid, String(a.doc));
    if (!doc) throw new Error(`knowledge document not found: '${a.doc}'`);
    if (doc.classification === "sensitive_local") {
      throw new Error("BLOCKED: sensitive_local knowledge document is not exposed over MCP");
    }
    return JSON.stringify(doc, null, 2);
  }
);

tool(
  "knowledge_list",
  "List knowledge documents for a server, optionally filtered by scope or status.",
  { uuid, scope: z.string().optional(), status: z.string().optional() },
  async (a) => {
    const profile = resolveServer(db, String(a.uuid));
    if (!profile) throw new Error(`unknown server: '${a.uuid}'`);
    const docs = listKnowledgeDocuments(db, profile.uuid, {
      scope: typeof a.scope === "string" ? (a.scope as KnowledgeScope) : undefined,
      status: typeof a.status === "string" ? (a.status as KnowledgeStatus) : undefined,
      includeSensitive: false,
    });
    return docs.length
      ? JSON.stringify(docs.map((d) => ({ id: d.id, path: d.path, title: d.title, scope: d.scope, status: d.status, updatedAt: d.updatedAt })), null, 2)
      : "(no knowledge documents)";
  }
);

tool(
  "knowledge_propose",
  "Propose a new or updated knowledge document draft (always saved as status=candidate for operator review).",
  {
    uuid,
    path: z.string(),
    title: z.string(),
    content: z.string(),
    scope: z.string().default("notes"),
    format: z.enum(["markdown", "json", "csv"]).default("markdown"),
    classification: z.enum(["public_server", "operator_internal"]).default("operator_internal"),
    source_ref: z.string().optional(),
  },
  async (a) => {
    const profile = resolveServer(db, String(a.uuid));
    if (!profile) throw new Error(`unknown server: '${a.uuid}'`);
    const doc = upsertKnowledgeDocument(db, {
      serverUuid: profile.uuid,
      serverId: profile.serverId || profile.uuid,
      path: String(a.path),
      title: String(a.title),
      format: (typeof a.format === "string" ? a.format : "markdown") as KnowledgeFormat,
      scope: (typeof a.scope === "string" ? a.scope : "notes") as KnowledgeScope,
      classification: (typeof a.classification === "string" ? a.classification : "operator_internal") as KnowledgeClassification,
      status: "candidate",
      content: String(a.content),
      sourceRef: typeof a.source_ref === "string" ? a.source_ref : null,
      createdBy: "mcp",
    });
    return JSON.stringify({ id: doc.id, path: doc.path, status: doc.status }, null, 2);
  }
);

tool(
  "sftp_list",
  "List a remote directory via the server's configured SFTP connection.",
  { uuid, directory: z.string().default("/") },
  async (a) =>
    withServerSftp(String(a.uuid), {}, async (session) =>
      JSON.stringify(await listRemoteDir(session, String(a.directory ?? "/")), null, 2)
    )
);

tool(
  "sftp_read",
  "Read a bounded slice of a remote text file over SFTP.",
  {
    uuid,
    path: z.string(),
    max_bytes: z.number().int().min(1).max(262144).optional(),
    start_line: z.number().int().positive().optional(),
    line_count: z.number().int().positive().max(400).optional(),
  },
  async (a) =>
    withServerSftp(String(a.uuid), {}, async (session) =>
      JSON.stringify(
        await readRemoteFileBounded(session, String(a.path), {
          maxBytes: typeof a.max_bytes === "number" ? a.max_bytes : undefined,
          startLine: typeof a.start_line === "number" ? a.start_line : undefined,
          lineCount: typeof a.line_count === "number" ? a.line_count : undefined,
        }),
        null,
        2
      )
    )
);

tool(
  "sftp_tail",
  "Tail the end of a large remote log or file over SFTP without reading from byte 0.",
  {
    uuid,
    path: z.string(),
    bytes: z.number().int().min(256).max(262144).optional(),
    lines: z.number().int().min(1).max(500).optional(),
  },
  async (a) =>
    withServerSftp(String(a.uuid), {}, async (session) =>
      JSON.stringify(
        await tailRemoteFile(session, String(a.path), {
          maxBytes: typeof a.bytes === "number" ? a.bytes : undefined,
          lines: typeof a.lines === "number" ? a.lines : undefined,
        }),
        null,
        2
      )
    )
);

tool(
  "sftp_download",
  "Download a remote file (binary-safe with SHA-256 verification) into the server workspace.",
  { uuid, remote_path: z.string(), local_path: z.string() },
  async (a) =>
    withServerSftp(String(a.uuid), {}, async (session, serverUuid) => {
      const dest = resolveInsideWorkspace(serverUuid, String(a.local_path));
      return JSON.stringify(await downloadRemoteFile(session, String(a.remote_path), dest), null, 2);
    })
);

tool(
  "sftp_upload",
  "Upload a binary or text file from the server workspace via staged SHA-256-verified SFTP swap. DESTRUCTIVE — needs exact per-call operator approval.",
  { uuid, local_path: z.string(), remote_path: z.string() },
  async (a) => {
    const blocked = await guard("sftp_upload", a);
    if (blocked) return blocked;
    return withServerSftp(String(a.uuid), { allowWrite: true }, async (session, serverUuid) => {
      const src = resolveInsideWorkspace(serverUuid, String(a.local_path));
      return JSON.stringify(await uploadRemoteFileStaged(session, src, String(a.remote_path)), null, 2);
    });
  }
);

await server.connect(new StdioServerTransport());
