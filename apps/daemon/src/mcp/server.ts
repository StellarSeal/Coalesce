#!/usr/bin/env bun
// MCP server exposing Pterodactyl capabilities to agentic providers (OpenCode, Crush, Claude Code, ...).
// Stdio transport. Endpoint reference: .agents/docs/pterodactyl-client-api.md
//
// Env:
//   COALESCE_PANEL_URL              panel base URL (required)
//   COALESCE_PTERO_KEY              ptlc_ client key (or COALESCE_CRED_REF)
//   COALESCE_CRED_REF               Windows Credential Manager target holding the key
//   COALESCE_MCP_ALLOW_DESTRUCTIVE  "1" to enable power + file_write (default: blocked)
//   COALESCE_DB_PATH                SQLite path for memory tools (default coalesce.db)

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { initDb } from "../db";
import { PterodactylClient } from "../api/pterodactyl";
import { getStoredCredential } from "../security/credentials";

const panelUrl = (process.env.COALESCE_PANEL_URL ?? "").replace(/\/+$/, "");
if (!panelUrl) throw new Error("COALESCE_PANEL_URL required");

const key =
  process.env.COALESCE_PTERO_KEY ??
  (process.env.COALESCE_CRED_REF ? getStoredCredential(process.env.COALESCE_CRED_REF) : "");
if (!key) throw new Error("COALESCE_PTERO_KEY or COALESCE_CRED_REF required");

const allowDestructive = process.env.COALESCE_MCP_ALLOW_DESTRUCTIVE === "1";
const db = initDb(process.env.COALESCE_DB_PATH ?? "coalesce.db");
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
const guard = (): string | null =>
  allowDestructive ? null : "BLOCKED: destructive ops need COALESCE_MCP_ALLOW_DESTRUCTIVE=1";

const uuid = z.string().describe("Pterodactyl server UUID (short or full)");

tool("list_servers", "List Pterodactyl servers visible to the API key.", {}, async () =>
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
  "Power action: start | stop | restart | kill. DESTRUCTIVE — gated by COALESCE_MCP_ALLOW_DESTRUCTIVE.",
  { uuid, signal: z.enum(["start", "stop", "restart", "kill"]) },
  async (a) => {
    const blocked = guard();
    if (blocked) return blocked;
    await client.power(String(a.uuid), a.signal as "start" | "stop" | "restart" | "kill");
    return `power: ${a.signal}`;
  }
);

tool(
  "send_command",
  "Send a console command to the running server (e.g. 'reload confirm', 'tps').",
  { uuid, command: z.string() },
  async (a) => {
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
  "Write/overwrite a file on the server. DESTRUCTIVE — gated by COALESCE_MCP_ALLOW_DESTRUCTIVE.",
  { uuid, path: z.string(), content: z.string() },
  async (a) => {
    const blocked = guard();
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
    const rows = db
      .query("SELECT kind, content, created_at FROM server_memories WHERE server_uuid = ? ORDER BY id DESC LIMIT 50")
      .all(String(a.uuid));
    return rows.length ? JSON.stringify(rows, null, 2) : "(no memories)";
  }
);

await server.connect(new StdioServerTransport());
