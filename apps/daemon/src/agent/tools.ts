// Agent tool registry. Each tool: OpenAI function schema + runner against Pterodactyl/SQLite.
// Destructive tools (write_file, power, send_command) run only with an exact, one-use
// operator approval bound to a live run. There is no blanket "allow destructive" switch.
// Console commands are gated blanket — no substring-based safe-command heuristic.

import type OpenAI from "openai";
import type { Db } from "../db";
import type { PterodactylClient } from "../api/pterodactyl";
import type { MemoryKind, PermissionMode } from "@coalesce/shared";
import { filesTree, fetchFiles, readServerFile, readLocal, writeDoc, writePlan, type Workspace } from "../workspace";
import { scanSkills, loadSkillBody } from "../skills";
import { autoApproveForRun, consumeApproval, requestInteractiveApproval } from "./approval";
import { addMemory } from "../db/queries";
import { wrapUntrustedServerData } from "../security/untrusted";

export interface ToolCtx {
  client: PterodactylClient;
  db: Db;
  uuid: string;
  serverId?: string;
  ws: Workspace;
  /** Live session identity; emitted explicitly alongside runId on events. */
  sessionId?: string;
  /** Live run identity; destructive tools need it for exact approval. */
  runId?: string;
  /** Active tool call identity for durable approval & audit binding. */
  toolCallId?: string;
  /** Abort signal for the active turn; cancels any waiting interactive approval. */
  signal?: AbortSignal;
  interactiveApproval?: boolean;
  /** Read-only turn: destructive tools are refused; propose changes with plan_write instead. */
  planMode?: boolean;
  /** Permission policy for destructive tools on a live run. */
  permissionMode?: PermissionMode;
}

export interface ToolDef {
  schema: OpenAI.Chat.Completions.ChatCompletionFunctionTool;
  destructive?: boolean;
  run: (args: Record<string, unknown>, ctx: ToolCtx) => Promise<string>;
}

const fn = (name: string, description: string, parameters: Record<string, unknown>): ToolDef["schema"] => ({
  type: "function" as const,
  function: { name, description, parameters },
});

const str = (v: unknown, fallback?: string): string =>
  typeof v === "string" ? v : (fallback ?? "");

export const TOOLS: ToolDef[] = [
  {
    schema: fn("read_logs", "Read the tail of a server log file (default logs/latest.log).", {
      type: "object",
      properties: {
        path: { type: "string", description: "File path relative to server root" },
        tail: { type: "number", description: "Number of trailing lines to return (default 200)" },
      },
    }),
    async run(args, ctx) {
      const path = str(args.path, "logs/latest.log");
      const tail = typeof args.tail === "number" ? Math.min(Math.trunc(args.tail), 2000) : 200;
      const content = await ctx.client.readFile(ctx.uuid, path);
      const lines = content.split(/\r?\n/);
      return wrapUntrustedServerData(path, lines.slice(-tail).join("\n") || "(empty file)");
    },
  },
  {
    schema: fn("read_file", "Read a file from the server (config, plugin config, source).", {
      type: "object",
      properties: { path: { type: "string" }, start: { type: "integer", minimum: 1 }, count: { type: "integer", minimum: 1, maximum: 400 }, search: { type: "string" } },
      required: ["path"],
    }),
    async run(args, ctx) {
      const path = str(args.path);
      return wrapUntrustedServerData(path, await readServerFile(ctx.client, ctx.uuid, () => ctx.ws, path, args));
    },
  },
  {
    schema: fn("write_file", "Write/overwrite a file on the server. DESTRUCTIVE.", {
      type: "object",
      properties: { path: { type: "string" }, content: { type: "string" } },
      required: ["path", "content"],
    }),
    destructive: true,
    async run(args, ctx) {
      await ctx.client.writeFile(ctx.uuid, str(args.path), str(args.content));
      return `wrote ${str(args.path)}`;
    },
  },
  {
    schema: fn(
      "send_command",
      "Send a console command to the running server (e.g. /reload confirm). DESTRUCTIVE — requires operator confirmation.",
      {
        type: "object",
        properties: { command: { type: "string" } },
        required: ["command"],
      }
    ),
    destructive: true,
    async run(args, ctx) {
      await ctx.client.sendCommand(ctx.uuid, str(args.command));
      return `sent: ${str(args.command)}`;
    },
  },
  {
    schema: fn("power", "Power action: start | stop | restart | kill. DESTRUCTIVE.", {
      type: "object",
      properties: { signal: { type: "string", enum: ["start", "stop", "restart", "kill"] } },
      required: ["signal"],
    }),
    destructive: true,
    async run(args, ctx) {
      const signal = str(args.signal) as "start" | "stop" | "restart" | "kill";
      if (!["start", "stop", "restart", "kill"].includes(signal)) return "invalid signal";
      await ctx.client.power(ctx.uuid, signal);
      return `power: ${signal}`;
    },
  },
  {
    schema: fn("memory_write", "Persist a note to server memory for future sessions.", {
      type: "object",
      properties: {
        kind: { type: "string", enum: ["bugfix", "anomaly", "context"] },
        content: { type: "string" },
      },
      required: ["kind", "content"],
    }),
    async run(args, ctx) {
      const kind = str(args.kind) as MemoryKind;
      if (!["bugfix", "anomaly", "context"].includes(kind)) return "invalid kind";
      addMemory(ctx.db, ctx.uuid, kind, str(args.content));
      return `memory saved (${kind})`;
    },
  },
  {
    schema: fn("files_tree", "Inspect the remote directory tree BEFORE fetching files. Depth-capped, budget-capped.", {
      type: "object",
      properties: {
        directory: { type: "string", description: "Root relative to server root (default /)" },
        depth: { type: "number", description: "Recursion depth, default 3, max 5" },
      },
    }),
    async run(args, ctx) {
      const tree = await filesTree(
        ctx.client,
        ctx.uuid,
        str(args.directory, "/"),
        Math.min(Math.trunc(Number(args.depth ?? 3)) || 3, 5)
      );
      return JSON.stringify(tree, null, 2);
    },
  },
  {
    schema: fn("fetch_files", "Fetch specific remote files into the local workspace, preserving relative paths.", {
      type: "object",
      properties: {
        paths: { type: "array", items: { type: "string" }, description: "File paths relative to server root" },
      },
      required: ["paths"],
    }),
    async run(args, ctx) {
      const paths = (args.paths as string[]) ?? [];
      if (!paths.length) return "no paths given";
      const written = await fetchFiles(ctx.client, ctx.uuid, ctx.ws, paths);
      return written.length ? `fetched into workspace files/: ${written.join(", ")}. Use read_local for slices or search.` : "nothing fetched (invalid paths?)";
    },
  },
  {
    schema: fn("read_local", "Read a slice of a file already cached in the workspace (see fetch_files / LARGE FILE notices), or grep it. Use for any file over 1000 lines.", {
      type: "object",
      properties: {
        path: { type: "string", description: "Server-root-relative path of the cached file" },
        start: { type: "number", description: "1-based first line (default 1)" },
        count: { type: "number", description: "Lines to return (default 200, max 400)" },
        search: { type: "string", description: "Case-insensitive substring; returns matching lines with numbers instead of a slice" },
      },
      required: ["path"],
    }),
    async run(args, ctx) {
      const p = str(args.path);
      return wrapUntrustedServerData(
        `local:${p}`,
        readLocal(ctx.ws, p, {
          start: typeof args.start === "number" ? args.start : undefined,
          count: typeof args.count === "number" ? args.count : undefined,
          search: typeof args.search === "string" ? args.search : undefined,
        })
      );
    },
  },
  {
    schema: fn("docs_write", "Write a markdown doc into the server workspace (discovery notes, learnings). Read before future tasks.", {
      type: "object",
      properties: {
        name: { type: "string", description: "kebab-case name, .md appended" },
        content: { type: "string" },
      },
      required: ["name", "content"],
    }),
    async run(args, ctx) {
      const name = writeDoc(ctx.ws, str(args.name), str(args.content));
      return `doc written: ${name}`;
    },
  },
  {
    schema: fn("plan_write", "Record a numbered change plan with a rollback note, then stop for operator approval. Does not change the server.", {
      type: "object",
      properties: {
        steps: { type: "array", items: { type: "string" }, description: "Ordered steps; name the tool and target of each" },
        rollback: { type: "string", description: "How to undo the change if it goes wrong" },
      },
      required: ["steps", "rollback"],
    }),
    async run(args, ctx) {
      const steps = Array.isArray(args.steps) ? args.steps.map((s) => String(s).trim()).filter(Boolean) : [];
      if (!steps.length) throw new Error("plan needs at least one step");
      const rollback = str(args.rollback).trim();
      if (!rollback) throw new Error("plan needs a rollback note");
      const body = ["# Plan", "", ...steps.map((s, i) => `${i + 1}. ${s}`), "", "## Rollback", rollback, ""].join("\n");
      const name = writePlan(ctx.ws, ctx.runId ?? "task", body.slice(0, 20_000));
      return `plan saved: plans/${name}. Stop here and wait for the operator to approve it.`;
    },
  },
  {
    schema: fn("load_skill", "Load full instructions of a skill by name (see Skills catalog in system prompt).", {
      type: "object",
      properties: {
        name: { type: "string" },
        arguments: { type: "string", description: "Optional $ARGUMENTS substitution" },
      },
      required: ["name"],
    }),
    async run(args) {
      const body = loadSkillBody(
        scanSkills(),
        str(args.name),
        typeof args.arguments === "string" ? str(args.arguments) : undefined
      );
      return body ?? `unknown skill: ${args.name}`;
    },
  },
];

/**
 * Tool reference for prompts, generated from the registry so it cannot drift.
 *
 * The schema alone is not enough: the provider sees names and parameters, but a
 * prompt that never lists them leaves the model guessing at what exists, what
 * each one is for, and which need operator approval. One line per tool.
 */
export function toolCatalog(): string {
  const lines = TOOLS.map((t) => {
    const name = String(t.schema.function.name ?? "");
    const purpose = String(t.schema.function.description ?? "").replace(/\s+/g, " ").trim();
    return `- ${name}${t.destructive ? " [needs operator approval]" : ""}: ${purpose}`;
  });
  return ["Available tools:", ...lines].join("\n");
}

/** Names of destructive tools, for prompts that must warn about them. */
export function destructiveToolNames(): string[] {
  return TOOLS.filter((t) => t.destructive).map((t) => String(t.schema.function.name ?? ""));
}
/** True when a successful call changes the server (the Implement phase). */
export const isMutatingTool = (name: string): boolean => TOOLS.some((t) => t.destructive && t.schema.function.name === name);

/** Read-only inspection tools; a call after a change counts as the Review phase. */
export const isReviewTool = (name: string): boolean => ["read_logs", "read_file", "files_tree", "fetch_files", "read_local"].includes(name);

export function toolSchemas(): OpenAI.Chat.Completions.ChatCompletionTool[] {
  return TOOLS.map((t) => t.schema);
}

export async function runTool(
  name: string,
  args: Record<string, unknown>,
  ctx: ToolCtx
): Promise<{ ok: boolean; content: string }> {
  const tool = TOOLS.find((t) => t.schema.function.name === name);
  if (!tool) return { ok: false, content: `unknown tool: ${name}` };
  if (ctx.planMode && tool.destructive) {
    return {
      ok: false,
      content: `BLOCKED: plan mode is on, so ${name} is not allowed. Propose the change with plan_write and stop; the operator turns plan mode off to apply it.`,
    };
  }
  if (tool.destructive) {
    if (!ctx.runId) {
      return {
        ok: false,
        content: `BLOCKED: '${name}' changes the server and needs exact operator approval, which only a live chat turn can ask for. Describe the change instead.`,
      };
    }

    // 1. Exact approval recorded in DB (server + run + tool + canonical args, one-use)
    let approved = !!ctx.db && consumeApproval(ctx.db, ctx.uuid, ctx.runId, name, args);

    // 2. Autonomous mode auto-approves known capabilities on a live non-plan run with durable audit
    if (!approved && ctx.permissionMode === "autonomous") {
      approved = autoApproveForRun(ctx.db, {
        serverUuid: ctx.uuid,
        serverId: ctx.serverId,
        sessionId: ctx.sessionId,
        runId: ctx.runId,
        toolCallId: ctx.toolCallId,
        tool: name,
        args,
      });
    }

    // 3. Otherwise ask the operator for this exact call
    if (!approved && ctx.interactiveApproval !== false) {
      approved = await requestInteractiveApproval(ctx.uuid, ctx.runId, name, args, undefined, {
        db: ctx.db,
        sessionId: ctx.sessionId,
        serverId: ctx.serverId,
        toolCallId: ctx.toolCallId,
        signal: ctx.signal,
      });
    }

    if (!approved) {
      return {
        ok: false,
        content: `BLOCKED: destructive operation '${name}' requires exact operator approval for this call (server, run, tool, arguments).`,
      };
    }
  }
  try {
    return { ok: true, content: await tool.run(args, ctx) };
  } catch (err) {
    return { ok: false, content: `tool error: ${err instanceof Error ? err.message : String(err)}` };
  }
}
