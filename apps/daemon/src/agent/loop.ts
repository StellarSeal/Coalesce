// Agent tool loop core (shared by CLI tasks and chat sessions) + CLI task wrapper.

import type { Db } from "../db";
import type { AgentTask, ExecutionStatus } from "@coalesce/shared";
import type { Provider } from "./provider";
import type { ToolCtx } from "./tools";
import { runTool, toolSchemas, toolCatalog, isMutatingTool, isReviewTool } from "./tools";
import { emitAgentEvent } from "./events";
import { getContextSettings, promptMemories } from "../db/queries";
import { TARGET_POLICY, targetLine, PIPELINE } from "./policy";
import { scanSkills, skillsCatalog } from "../skills";
import { readSetup, type Workspace } from "../workspace";

const MAX_ITERATIONS = 12;

export interface LoopMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: unknown;
  tool_calls?: unknown;
  tool_call_id?: string;
  /** Tool-result outcome as known at execution time (persisted for the UI). */
  ok?: boolean;
}

/** Raw tool-calling loop. Returns final text + every generated message (assistant + tool). */
export async function runToolLoop(
  provider: Provider,
  ctx: ToolCtx,
  messages: LoopMessage[],
  maxIter = MAX_ITERATIONS,
  taskId?: string,
  /** Durable-persistence hook: called for each generated message as soon as
   * it exists — assistant envelope BEFORE its tools execute, each tool result
   * right after execution. A later failure cannot lose the transcript. */
  onMessage?: (m: LoopMessage) => void,
  /** Abort the provider stream (P2): requester gone → stop iterating + billing. */
  signal?: AbortSignal
): Promise<{ finalContent: string; newMessages: LoopMessage[]; hitLimit: boolean; unverified: boolean }> {
  const newMessages: LoopMessage[] = [];
  let finalContent = "";
  let hitLimit = true;
  // Review gate: a successful change with no read after it is nudged once, never hard-blocked.
  let unreviewed = false;
  let nudged = false;
  for (let i = 0; i < maxIter; i++) {
    // Nothing to ask for once the operator stopped: leave before billing a
    // request whose answer nobody will read.
    if (signal?.aborted) break;
    if (taskId) emitAgentEvent({ type: "agent:iteration", taskId, n: i });
    // Live text: provider streams accumulated text; emit coalesced (150ms) so a
    // long reply cannot flood the client, plus one final flush per iteration.
    let lastDeltaEmit = 0;
    let streamedText = "";
    const onDelta = taskId
      ? (t: string) => {
          streamedText = t;
          if (Date.now() - lastDeltaEmit >= 150) {
            lastDeltaEmit = Date.now();
            emitAgentEvent({ type: "agent:text_delta", taskId, text: t });
          }
        }
      : undefined;
    const msg = (await provider.chat(messages as never, toolSchemas(), onDelta, signal)) as unknown as LoopMessage;
    if (taskId && streamedText) {
      emitAgentEvent({ type: "agent:text_delta", taskId, text: streamedText });
    }
    const usage = taskId ? provider.usage?.() : undefined;
    if (taskId && usage) {
      emitAgentEvent({ type: "agent:usage", taskId, contextTokens: usage, limit: getContextSettings(ctx.db).limit });
    }
    messages.push(msg);
    newMessages.push(msg);
    onMessage?.(msg);
    const toolCalls = (msg as { tool_calls?: unknown[] }).tool_calls;
    if (!toolCalls?.length && unreviewed && !nudged && i < maxIter - 1 && !signal?.aborted) {
      nudged = true;
      messages.push({
        role: "user",
        content: "Review step: you changed the server but have not read anything since. Read the file or fresh logs now to confirm the change, then give your final answer. If it cannot be confirmed, say so plainly.",
      });
      continue;
    }
    if (!toolCalls?.length) {
      finalContent = String((msg as { content?: unknown }).content ?? "").trim();
      hitLimit = false;
      break;
    }
    for (const tc of toolCalls as { id: string; function: { name: string; arguments: string } }[]) {
      // A stop requested mid-batch must not keep executing queued calls:
      // everything already done is persisted, so unwind from here.
      if (signal?.aborted) throw signal.reason ?? new Error("aborted");
      let args: Record<string, unknown> | null = null;
      try {
        const parsed = JSON.parse(tc.function.arguments || "{}");
        if (parsed && typeof parsed === "object") args = parsed as Record<string, unknown>;
      } catch {
        // malformed — handled below, never dispatched
      }
      if (taskId) {
        emitAgentEvent({
          type: "agent:tool",
          taskId,
          tool: tc.function.name,
          argsPreview: args ? JSON.stringify(args).slice(0, 200) : "(malformed arguments)",
          toolCallId: tc.id,
        });
      }
      // Unparseable or non-object arguments are never dispatched to the tool —
      // an explicit failure result is recorded instead of a blind empty-args call.
      let toolOutcome: { ok: boolean; content: string };
      if (args) {
        ctx.toolCallId = tc.id;
        try {
          toolOutcome = await runTool(tc.function.name, args, ctx);
        } finally {
          ctx.toolCallId = undefined;
        }
      } else {
        toolOutcome = {
          ok: false as const,
          content: "error: malformed tool arguments (unparseable JSON) — not dispatched",
        };
      }
      const { ok, content: result } = toolOutcome;
      if (taskId) {
        emitAgentEvent({
          type: "agent:tool_result",
          taskId,
          tool: tc.function.name,
          ok,
          toolCallId: tc.id,
        });
      }
      if (ok && isMutatingTool(tc.function.name)) unreviewed = true;
      else if (ok && isReviewTool(tc.function.name)) unreviewed = false;
      const toolMsg: LoopMessage = { role: "tool", content: result, tool_call_id: tc.id, ok };
      messages.push(toolMsg);
      newMessages.push(toolMsg);
      onMessage?.(toolMsg);
    }
  }
  return { finalContent, newMessages, hitLimit, unverified: unreviewed };
}

// --- CLI/task path (no session): memory-hydrated prompt + exec log audit ---

export interface LoopDeps {
  db: Db;
  provider: Provider;
  ctx: ToolCtx;
}

export function buildSystemPrompt(db: Db, uuid: string, ws?: Workspace): string {
  const memories = promptMemories(db, uuid);
  const memoryBlock = memories.length
    ? memories.map((m) => `- [${m.kind}] ${m.content}`).join("\n")
    : "(no prior memories)";
  const setup = ws ? readSetup(ws) : {};
  return [
    "You are Coalesce, an autonomous Minecraft server operations agent.",
    "Workflow: inspect (files_tree) → fetch only relevant files (fetch_files) → diagnose → fetch_files the target before write_file → verify (send_command/read_logs) → persist learnings (docs_write, memory_write).",
    "Destructive tools are blocked unless the operator confirmed the task. If blocked, finish with an explanation instead.",
    toolCatalog(),
    "After patching, ALWAYS verify: apply, reload/restart if needed, read fresh logs, confirm the error is gone.",
    TARGET_POLICY,
    targetLine(uuid),
    PIPELINE,
    setup.instructions ? `Operator custom instructions (per-server):\n${setup.instructions}` : "",
    "Prior server memories:",
    memoryBlock,
    skillsCatalog(scanSkills()),
  ]
    .filter(Boolean)
    .join("\n");
}

export async function runTask(
  deps: LoopDeps,
  task: AgentTask
): Promise<{ summary: string; status: ExecutionStatus }> {
  const { db, provider, ctx } = deps;
  const messages: LoopMessage[] = [
    { role: "system", content: buildSystemPrompt(db, task.serverUuid, ctx.ws) },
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
