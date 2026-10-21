// Agent tool loop core (shared by CLI tasks and chat sessions) + CLI task wrapper.

import type { Db } from "../db";
import type { AgentTask, ExecutionStatus } from "@coalesce/shared";
import type { Provider } from "./provider";
import type { ToolCtx } from "./tools";
import { runTool, toolSchemas } from "./tools";

const MAX_ITERATIONS = 12;

export interface LoopMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: unknown;
  tool_calls?: unknown;
  tool_call_id?: string;
}

/** Raw tool-calling loop. Returns final text + every generated message (assistant + tool). */
export async function runToolLoop(
  provider: Provider,
  ctx: ToolCtx,
  messages: LoopMessage[],
  maxIter = MAX_ITERATIONS
): Promise<{ finalContent: string; newMessages: LoopMessage[]; hitLimit: boolean }> {
  const newMessages: LoopMessage[] = [];
  let finalContent = "";
  let hitLimit = true;
  for (let i = 0; i < maxIter; i++) {
    const msg = (await provider.chat(messages as never, toolSchemas())) as unknown as LoopMessage;
    messages.push(msg);
    newMessages.push(msg);
    const toolCalls = (msg as { tool_calls?: unknown[] }).tool_calls;
    if (!toolCalls?.length) {
      finalContent = String((msg as { content?: unknown }).content ?? "").trim();
      hitLimit = false;
      break;
    }
    for (const tc of toolCalls as { id: string; function: { name: string; arguments: string } }[]) {
      let args: Record<string, unknown> = {};
      try {
        args = JSON.parse(tc.function.arguments || "{}");
      } catch {
        // empty args
      }
      const result = await runTool(tc.function.name, args, ctx);
      const toolMsg: LoopMessage = { role: "tool", content: result, tool_call_id: tc.id };
      messages.push(toolMsg);
      newMessages.push(toolMsg);
    }
  }
  return { finalContent, newMessages, hitLimit };
}

// --- CLI/task path (no session): memory-hydrated prompt + exec log audit ---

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
    "Workflow: inspect (files_tree) → fetch only relevant files (fetch_files) → diagnose → backup_create before write_file → verify (send_command/read_logs) → persist learnings (docs_write, memory_write).",
    "Destructive tools are blocked unless the operator confirmed the task. If blocked, finish with an explanation instead.",
    "After patching, ALWAYS verify: apply, reload/restart if needed, read fresh logs, confirm the error is gone.",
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
  const messages: LoopMessage[] = [
    { role: "system", content: buildSystemPrompt(db, task.serverUuid) },
    { role: "user", content: task.prompt },
  ];
  const { finalContent, hitLimit } = await runToolLoop(provider, ctx, messages);
  const summary = hitLimit ? `stopped: exceeded tool iterations without final answer` : finalContent;
  const status: ExecutionStatus = summary ? (hitLimit ? "failed" : "success") : "failed";
  db.query(
    "INSERT INTO execution_logs (server_uuid, task, summary, status, created_at) VALUES (?, ?, ?, ?, ?)"
  ).run(task.serverUuid, task.prompt, summary.slice(0, 4000), status, new Date().toISOString());
  return { summary, status };
}
