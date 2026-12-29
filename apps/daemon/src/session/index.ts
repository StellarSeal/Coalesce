// Chat session service: history, token budget, compact (goose port — .agents/docs/goose-compact-skills.md).
// Summary = user-role message; originals flipped agent_invisible; most recent user message preserved.

import type { Db } from "../db";
import type { ChatMessage } from "@coalesce/shared";
import type { Provider } from "../agent/provider";
import type { LoopMessage, } from "../agent/loop";
import { runToolLoop } from "../agent/loop";
import type { ToolCtx } from "../agent/tools";
import { toolCatalog } from "../agent/tools";
import {
  addMessage,
  listMessages,
  markMessagesInvisible,
  markCompacted,
  setContextTokens,
  touchSession,
  getSession,
  getServer,
  setSessionTitle,
  getContextSettings,
  createRun,
  finishRun,
  reconcileInterruptedToolCalls,
  promptMemories,
} from "../db/queries";
import { readSetup, listDocs, readDoc, type Workspace } from "../workspace";
import { scanSkills, skillsCatalog } from "../skills";
import { emitAgentEvent } from "../agent/events";
import { denyPendingForRun } from "../agent/approval";
import { TARGET_POLICY, targetLine, PIPELINE, PLAN_MODE_NOTICE } from "../agent/policy";
import { providerStatus } from "../agent";
import { autoTitle } from "./title";
import { beginSessionTurn, endSessionTurn, combineSignals, isAbortError, wasStopped, checkpoint } from "./abort";
import { distillSession } from "./distill";
import { redact, redactToolArguments } from "../security/redact";

export interface SessionDeps {
  db: Db;
  provider: Provider;
  ctx: ToolCtx;
  sessionId: string;
  /** Abort the provider stream (P2): requester gone → stop iterating + billing. */
  signal?: AbortSignal;
}

export const contextLimit = (db: Db): number => getContextSettings(db).limit;

// ponytail: chars/4 estimate — no tokenizer dep; swap if estimates misbehave.
export const estimateTokens = (text: string): number => Math.ceil(text.length / 4);

export function sessionTokens(db: Db, sessionId: string): number {
  return listMessages(db, sessionId, true).reduce((n, m) => n + estimateTokens(m.content), 0);
}

/** Estimated context: visible history + system prompt (no workspace → history only). */
export function estimateContext(db: Db, sessionId: string, ws?: Workspace, uuid?: string): number {
  const sys = ws && uuid ? estimateTokens(buildSessionSystemPrompt(db, ws, uuid)) : 0;
  return sessionTokens(db, sessionId) + sys;
}

/** Persist context_tokens (provider-reported usage preferred) + emit agent:usage. */
export function updateContextTokens(db: Db, sessionId: string, ws?: Workspace, uuid?: string, usage?: number): number {
  const contextTokens = usage || estimateContext(db, sessionId, ws, uuid);
  setContextTokens(db, sessionId, contextTokens);
  emitAgentEvent({ type: "agent:usage", taskId: sessionId, contextTokens, limit: contextLimit(db) });
  return contextTokens;
}

/** After the first successful reply: replace a default title with the first user message. */
export function maybeAutoTitle(db: Db, sessionId: string): void {
  const s = getSession(db, sessionId);
  const users = listMessages(db, sessionId).filter((m) => m.role === "user");
  // Earliest user message, not "exactly one": a failed first turn must not
  // block titling. autoTitle only replaces default titles, so this is idempotent.
  if (!s || users.length === 0) return;
  const t = autoTitle(s.title, users[0].content);
  if (t) setSessionTitle(db, sessionId, t);
}

// --- message packing (assistant tool_calls + tool results survive the DB round-trip) ---

function packAssistant(text: string | null, toolCalls: unknown[]): string {
  // Redact only the saved copy. The loop still needs the original arguments
  // for approval and execution, and the call IDs must match tool results.
  return JSON.stringify({ text: text && redact(text), tool_calls: toolCalls }, (key, value) =>
    key === "arguments" ? redactToolArguments(value) : value
  );
}

function unpackAssistant(content: string): { text: string | null; toolCalls: unknown[] } {
  try {
    const p = JSON.parse(content) as { text?: string | null; tool_calls?: unknown[] };
    return { text: p.text ?? null, toolCalls: p.tool_calls ?? [] };
  } catch {
    return { text: content, toolCalls: [] };
  }
}

const SUMMARY_PREFIX = "# Conversation Summary\n\n";
const ACK_PREFIX = "Your context was compacted.";

/** Move the latest compaction summary + ack pair to the front while preserving order. */
function moveSummaryPairFirst<T extends { role: string; content?: unknown }>(items: T[]): T[] {
  let summaryIdx = -1;
  for (let i = items.length - 2; i >= 0; i--) {
    const a = items[i];
    const b = items[i + 1];
    if (
      a.role === "user" &&
      typeof a.content === "string" &&
      a.content.startsWith(SUMMARY_PREFIX) &&
      b.role === "assistant" &&
      typeof b.content === "string" &&
      b.content.startsWith(ACK_PREFIX)
    ) {
      summaryIdx = i;
      break;
    }
  }
  if (summaryIdx <= 0) return items;
  const copy = items.slice();
  const pair = copy.splice(summaryIdx, 2);
  copy.unshift(...pair);
  return copy;
}

export function historyToProviderMessages(db: Db, sessionId: string): LoopMessage[] {
  const rows = db.query('SELECT run_id FROM chat_messages WHERE session_id = ? AND agent_visible = 1 ORDER BY id').all(sessionId) as { run_id: string | null }[];
  const messages = listMessages(db, sessionId, true).map((m) => {
    if (m.role === "assistant") {
      const { text, toolCalls } = unpackAssistant(m.content);
      return {
        role: "assistant",
        content: text,
        ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
      } as LoopMessage;
    }
    if (m.role === "tool") {
      try {
        const p = JSON.parse(m.content) as { tool_call_id?: string; content?: string };
        return { role: "tool", content: p.content ?? "", tool_call_id: p.tool_call_id ?? "" } as LoopMessage;
      } catch {
        return { role: "tool", content: m.content, tool_call_id: "" } as LoopMessage;
      }
    }
    return { role: m.role, content: m.content } as LoopMessage;
  });
  // Recovery rows are appended durably, possibly after later turns. Pair tool
  // results with their envelope before replay; never dispatch historical calls.
  const queues = new Map<string, { indices: number[]; next: number }>();
  const key = (index: number, id: string) => JSON.stringify([rows[index].run_id, id]);
  messages.forEach((message, index) => {
    if (message.role !== 'tool' || !message.tool_call_id) return;
    const k = key(index, message.tool_call_id);
    if (!queues.has(k)) queues.set(k, { indices: [], next: 0 });
    queues.get(k)!.indices.push(index);
  });
  const emitted = new Set<number>();
  const ordered: LoopMessage[] = [];
  messages.forEach((message, index) => {
    if (emitted.has(index)) return;
    emitted.add(index);
    ordered.push(message);
    if (message.role !== 'assistant' || !Array.isArray(message.tool_calls)) return;
    for (const call of message.tool_calls as { id?: string }[]) {
      if (!call?.id) continue;
      const queue = queues.get(key(index, call.id));
      if (!queue) continue;
      while (queue.next < queue.indices.length && emitted.has(queue.indices[queue.next])) queue.next++;
      if (queue.next === queue.indices.length) continue;
      const result = queue.indices[queue.next++];
      emitted.add(result);
      ordered.push(messages[result]);
    }
  });
  // Auto-compaction appends the summary + ack AFTER the retained latest turn so
  // durable IDs stay append-only. Replay that pair first so chronology is:
  // older summary -> ack -> retained turn -> new prompt.
  return moveSummaryPairFirst(ordered);
}

// --- system prompt: setup + docs lookup + memories ("always look-up before performing a task") ---

export function buildSessionSystemPrompt(db: Db, ws: Workspace, uuid: string, planMode = false): string {
  const setup = readSetup(ws);
  const docs = listDocs(ws)
    .slice(0, 20)
    .map((d) => `# ${d}\n${readDoc(ws, d) ?? ""}`)
    .join("\n\n")
    .slice(0, 8000);
  const memories = promptMemories(db, uuid);
  return [
    "You are Coalesce, an autonomous Minecraft server operations agent in a chat session.",
    "Workflow: inspect (files_tree) → fetch only relevant files (fetch_files) → diagnose → fetch_files the target before write_file → verify (send_command/read_logs) → persist learnings (docs_write, memory_write).",
    "Destructive tools are blocked unless the operator confirmed. If blocked, explain what needs confirmation.",
    toolCatalog(),
    "ALREADY-KNOWN context (setup, docs, memories) is provided below — consult it before investigating from scratch.",
    TARGET_POLICY,
    targetLine(uuid),
    PIPELINE,
    planMode ? PLAN_MODE_NOTICE : "",
    setup.description ? `Server description: ${setup.description}` : "",
    setup.context ? `Operator context: ${setup.context}` : "",
    setup.conventions ? `Conventions: ${setup.conventions}` : "",
    setup.instructions ? `Operator custom instructions (per-server):\n${setup.instructions}` : "",
    memories.length
      ? "Prior memories:\n" + memories.map((m) => `- [${m.kind}] ${m.content}`).join("\n")
      : "",
    docs ? "Workspace docs (discovery notes from previous sessions):\n" + docs : "",
    skillsCatalog(scanSkills()),
  ]
    .filter(Boolean)
    .join("\n");
}

// --- session turn lock: one active mutation per session, explicit conflict ---

const activeRuns = new Set<string>();

/** Thrown when a send/compact/delete targets a session with an active turn. */
export class SessionBusyError extends Error {
  constructor(sessionId: string) {
    super(`session ${sessionId} has an active turn`);
  }
}

export const isSessionBusy = (sessionId: string): boolean => activeRuns.has(sessionId);

/**
 * Serialize per-session mutations (turn, compact, CLI mirror): one at a time,
 * explicit conflict. Releases in finally - a throw in snapshot/run-row setup
 * must not leak the lock.
 */
export async function withSessionLock<T>(sessionId: string, action: () => Promise<T>): Promise<T> {
  return withSessionLocks([sessionId], action);
}

/** Acquire the whole batch synchronously: conflict before any side effects. */
export async function withSessionLocks<T>(sessionIds: string[], action: () => Promise<T>): Promise<T> {
  const ids = [...new Set(sessionIds)].sort();
  const busy = ids.find((id) => activeRuns.has(id));
  if (busy) throw new SessionBusyError(busy);
  ids.forEach((id) => activeRuns.add(id));
  try {
    return await action();
  } finally {
    ids.forEach((id) => activeRuns.delete(id));
  }
}

const deletingServers = new Set<string>();
export const isServerDeleting = (uuid: string): boolean => deletingServers.has(uuid);

/** Block session creation/turns while the server's backend mirrors are purged. */
export async function withServerDeletion<T>(uuid: string, action: () => Promise<T>): Promise<T> {
  if (deletingServers.has(uuid)) throw new SessionBusyError(uuid);
  deletingServers.add(uuid);
  try {
    return await action();
  } finally {
    deletingServers.delete(uuid);
  }
}

function checkSession(deps: SessionDeps): void {
  if (isServerDeleting(deps.ctx.uuid)) throw new SessionBusyError(deps.sessionId);
  if (!getSession(deps.db, deps.sessionId)) throw new Error("session no longer exists");
}

// --- compact (goose port) ---

export async function compactSession(deps: SessionDeps, manual: boolean): Promise<string> {
  return withSessionLock(deps.sessionId, () => {
    checkSession(deps);
    return compactSessionCore(deps, manual);
  });
}

const COMPACTION_MAX_CHARS = 60_000;
const COMPACTION_HEAD_CHARS = 10_000;
const COMPACTION_OMISSION_MARKER = "\n\n[... older middle messages omitted ...]\n\n";

/**
 * Bound compaction input while retaining both the opening goal and the most
 * recent messages (avoiding silent loss of recent work past 60k chars).
 */
export function formatCompactionInput(formatted: string, maxChars = COMPACTION_MAX_CHARS): string {
  if (formatted.length <= maxChars) return formatted;
  const available = Math.max(0, maxChars - COMPACTION_OMISSION_MARKER.length);
  const head = Math.min(maxChars === COMPACTION_MAX_CHARS ? COMPACTION_HEAD_CHARS : Math.floor(available / 6), available);
  const tail = available - head;
  return `${formatted.slice(0, head)}${COMPACTION_OMISSION_MARKER}${tail > 0 ? formatted.slice(-tail) : ""}`;
}

async function compactSessionCore(deps: SessionDeps, manual: boolean): Promise<string> {
  const { db, provider, sessionId } = deps;
  reconcileInterruptedToolCalls(db, sessionId);
  const visible = listMessages(db, sessionId, true);
  if (visible.length < 2) return "nothing to compact";

  // Compute cutoff BEFORE summarizing so we only spend budget on messages being hidden.
  // Keeping from the most recent user message onward preserves tool-call/result pairs intact.
  const lastUser = [...visible].reverse().find((m) => m.role === "user");
  const cutoff = manual || !lastUser ? visible[visible.length - 1].id + 1 : lastUser.id;
  const toSummarize = moveSummaryPairFirst(visible.filter((m) => m.id < cutoff));
  if (toSummarize.length === 0) return "nothing to compact";

  const formatted = toSummarize.map((m) => `${m.role}: ${m.content}`).join("\n\n");
  const bounded = formatCompactionInput(formatted);
  const summaryMsg = await provider.chat([
    {
      role: "system",
      content: `Conversation history to summarize:\n\n${bounded}`,
    },
    {
      role: "user",
      content:
        "Summarize this conversation for continuation. Cover, as markdown sections: user_intent, technical_concepts, files (path + what was learned), errors_and_fixes (quote key errors verbatim), pending_tasks, current_work, next_step. Self-contained, importance-ordered, quote liberally, invent nothing.",
    },
  ]);
  const summaryText = redact(String((summaryMsg as { content?: unknown }).content ?? "").trim());
  if (!summaryText) throw new Error("compaction produced empty summary");

  markMessagesInvisible(db, sessionId, cutoff);

  addMessage(db, sessionId, "user", `# Conversation Summary\n\n${summaryText}`);
  addMessage(
    db,
    sessionId,
    "assistant",
    "Your context was compacted. The previous message contains a summary of the conversation so far. Continue from it; do not mention that you read a summary."
  );
  markCompacted(db, sessionId, sessionTokens(db, sessionId));
  updateContextTokens(db, sessionId, deps.ctx.ws, deps.ctx.uuid);
  return summaryText;
}

// --- session turn ---

export async function runSessionTurn(
  deps: SessionDeps,
  userMessage: string
): Promise<{ reply: string; compacted: boolean }> {
  const { db, provider, ctx, sessionId } = deps;
  // The lock covers snapshot + run-row creation too: a throw there releases
  // via the helper finally and leaves no run row behind.
  return withSessionLock(sessionId, async () => {
    checkSession(deps);
    reconcileInterruptedToolCalls(db, sessionId);
    // Nonsecret settings snapshot at run start — audit which config a run used.
    // Edits to setup/settings apply from the next run (prompts are built per turn).
    const settingsSnapshot = {
      ...(await providerStatus(db)), // configured/provider/model/baseUrl/source — never the key
      instructionsChars: readSetup(ctx.ws).instructions?.length ?? 0,
    };
    const serverId = ctx.serverId || getServer(db, ctx.uuid)?.serverId || ctx.uuid;
    const runId = createRun(db, sessionId, ctx.uuid, settingsSnapshot);
    ctx.runId = runId;
    ctx.sessionId = sessionId;
    ctx.serverId = serverId;
    let runState: "succeeded" | "failed" | "interrupted" = "succeeded";
    let doneSummary = "";
    let taskStarted = false;
    // Daemon-owned stop signal. The request signal covers "client gone"; this
    // one covers an explicit Stop that outlives the open request.
    const stopSignal = beginSessionTurn(sessionId);
    const combinedSignal = combineSignals(deps.signal, stopSignal);
    ctx.signal = combinedSignal;
    try {
      let compacted = false;
      const cs = getContextSettings(db);
      // Same number the UI shows (stored, provider usage preferred) — or the estimate if higher.
      const ctxNow = Math.max(getSession(db, sessionId)?.contextTokens ?? 0, estimateContext(db, sessionId, ctx.ws, ctx.uuid));
      if (cs.autoCompact && ctxNow >= cs.threshold * cs.limit) {
        const result = await compactSessionCore(deps, false);
        compacted = result !== "nothing to compact";
      }
      addMessage(db, sessionId, "user", userMessage, true, runId);
      emitAgentEvent({ type: "agent:task_start", taskId: sessionId, sessionId, serverUuid: ctx.uuid, serverId, prompt: userMessage, runId });
      taskStarted = true;
      const messages: LoopMessage[] = [
        { role: "system", content: buildSessionSystemPrompt(db, ctx.ws, ctx.uuid, ctx.planMode === true) },
        ...historyToProviderMessages(db, sessionId),
      ];
      // Durable transcript: each assistant envelope persists BEFORE its tools
      // execute; each tool result persists right after execution. A provider
      // failure mid-loop cannot lose completed work.
      const persist = (m: LoopMessage) => {
        if (m.role === "assistant") {
          addMessage(
            db,
            sessionId,
            "assistant",
            packAssistant(String(m.content ?? ""), (m.tool_calls as unknown[] | undefined) ?? []),
            true,
            runId
          );
        } else if (m.role === "tool") {
          addMessage(
            db,
            sessionId,
            "tool",
            JSON.stringify({
              tool_call_id: m.tool_call_id,
              content: redact(String(m.content ?? "")),
              ...(m.ok === undefined ? {} : { ok: m.ok }),
            }),
            true,
            runId
          );
        }
      };
      const { finalContent, hitLimit } = await runToolLoop(
        provider,
        ctx,
        messages,
        12,
        sessionId,
        persist,
        // Either the requester going away or an operator Stop ends the loop.
        combinedSignal
      );
      // A stop is a checkpoint, not a failure: the user message and every
      // completed tool result are already durable, so the next turn resumes
      // from them. Mark the turn interrupted and leave a visible boundary.
      const stopped = wasStopped(sessionId);
      const outcome = stopped ? "(stopped by operator)" : hitLimit ? "(stopped: tool iteration limit reached — try a narrower request)" : finalContent;
      if (stopped || hitLimit) {
        runState = "interrupted";
        addMessage(db, sessionId, "assistant", packAssistant(outcome, []), true, runId);
      }
      updateContextTokens(db, sessionId, ctx.ws, ctx.uuid, provider.usage?.());
      if (!stopped && !hitLimit) maybeAutoTitle(db, sessionId);
      touchSession(db, sessionId);
      doneSummary = redact(outcome).slice(0, 500);
      return { reply: outcome, compacted };
    } catch (e) {
      // An operator Stop unwinds the loop as an abort. Treat it as a normal
      // end of turn: the transcript is intact and the run is resumable.
      if (isAbortError(e) && wasStopped(sessionId)) {
        runState = "interrupted";
        const outcome = "(stopped by operator)";
        addMessage(db, sessionId, "assistant", packAssistant(outcome, []), true, runId);
        touchSession(db, sessionId);
        doneSummary = outcome;
        return { reply: outcome, compacted: false };
      }
      // The requester leaving is not a session failure either: nothing
      // durable was lost, and the client may reconnect and continue.
      if (isAbortError(e)) {
        runState = "interrupted";
        doneSummary = "(interrupted)";
        throw e;
      }
      runState = "failed";
      doneSummary = redact(e instanceof Error ? e.message : String(e)).slice(0, 500);
      throw e;
    } finally {
      denyPendingForRun(runId);
      finishRun(db, runId, runState);
      // Distil the finished turn into durable knowledge for later sessions.
      // Reads only persisted rows, so a stopped or failed turn distils too.
      try {
        distillSession({ db, sessionId, runId, outcome: runState });
      } catch {
        // Distillation is a convenience, never a reason to fail a turn.
      }
      // Flush the WAL so durable terminal state survives even an abrupt exit.
      checkpoint(db);
      endSessionTurn(sessionId);
      if (taskStarted) {
        emitAgentEvent({ type: "agent:done", taskId: sessionId, sessionId, serverId, summary: doneSummary, runId });
      }
    }
  });
}

export type { ChatMessage };
