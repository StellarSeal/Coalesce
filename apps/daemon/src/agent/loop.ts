// Agent task loop: context retrieval → LLM tool-calling → verification → memory ingest.
// Loop bounded by MAX_ITERATIONS; every run writes an execution_logs row.

import type { Db } from "../db";
import type { AgentTask, ExecutionStatus } from "@coalesce/shared";
import type { Provider } from "./provider";
import type { ToolCtx } from "./tools";
import { runTool, toolSchemas } from "./tools";

const MAX_ITERATIONS = 12;

export interface LoopDeps {
  db: Db;
  provider: Provider;
  ctx: ToolCtx;
}

interface MemoryRow {
  kind: string;
  content: string;
}

function buildSystemPrompt(db: Db, uuid: string): string {
  const memories = db
    .query("SELECT kind, content FROM server_memories WHERE server_uuid = ? ORDER BY id DESC LIMIT 30")
    .all(uuid) as MemoryRow[];
  const memoryBlock = memories.length
    ? memories.map((m) => `- [${m.kind}] ${m.content}`).join("\n")
    : "(no prior memories)";
  return [
    "You are Coalesce, an autonomous Minecraft server operations agent.",
    "You manage a remote Pterodactyl-hosted server via tools: read logs, read/write files, send console commands, control power, persist memories.",
    "Workflow: investigate (read_logs/read_file) → diagnose → patch (write_file) → verify (send_command/restart, then read_logs) → persist learnings (memory_write).",
    "Destructive tools are blocked unless the operator confirmed the task. If blocked, finish with an explanation instead.",
    "After patching, ALWAYS verify: apply the change, trigger reload/restart if needed, read fresh logs, confirm the error is gone.",
    "",
    `Server UUID: ${uuid}`,
    "Prior server memories:",
    memoryBlock,
  ].join("\n");
}

export async function runTask(
  deps: LoopDeps,
  task: AgentTask
): Promise<{ summary: string; status: ExecutionStatus }> {
  const { db, provider, ctx } = deps;
  const messages: {
    role: "system" | "user" | "assistant" | "tool";
    content: unknown;
    tool_calls?: unknown;
    tool_call_id?: string;
  }[] = [
    { role: "system", content: buildSystemPrompt(db, task.serverUuid) },
    { role: "user", content: task.prompt },
  ];

  let summary = "";
  let status: ExecutionStatus = "failed";

  for (let i = 0; i < MAX_ITERATIONS; i++) {
    const msg = await provider.chat(
      messages as never,
      toolSchemas()
    );
    messages.push(msg as never);

    const toolCalls = (msg as { tool_calls?: unknown[] }).tool_calls;
    if (!toolCalls?.length) {
      summary = String((msg as { content?: unknown }).content ?? "").trim();
      status = summary ? "success" : "failed";
      break;
    }
    for (const tc of toolCalls as { id: string; function: { name: string; arguments: string } }[]) {
      let args: Record<string, unknown> = {};
      try {
        args = JSON.parse(tc.function.arguments || "{}");
      } catch { /* empty args */ }
      const result = await runTool(tc.function.name, args, ctx);
      messages.push({ role: "tool", content: result, tool_call_id: tc.id });
    }
  }

  if (!summary) {
    summary = `stopped: exceeded ${MAX_ITERATIONS} tool iterations without final answer`;
    status = "failed";
  }

  db.query(
    "INSERT INTO execution_logs (server_uuid, task, summary, status, created_at) VALUES (?, ?, ?, ?, ?)"
  ).run(task.serverUuid, task.prompt, summary.slice(0, 4000), status, new Date().toISOString());

  return { summary, status };
}
