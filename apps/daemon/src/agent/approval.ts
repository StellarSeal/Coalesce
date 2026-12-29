// Exact-call approval module: server + run + tool + canonical arguments.
// Enforces one-use, argument-bound, server-bound approval before remote mutations,
// with operation_approvals & audit_events (schema v3) as the authoritative store.

import type { Db } from "../db";
import { emitAgentEvent } from "./events";
import { getCapability } from "../capabilities/registry";
import {
  canonicalizeArgs,
  consumeOperationApproval,
  createOperationApproval,
  PREAPPROVAL_TTL_MS,
  resolveOperationApproval,
} from "../capabilities/audit";

export { canonicalizeArgs };

export interface PendingApproval {
  id: string;
  serverUuid: string;
  serverId?: string;
  sessionId?: string;
  runId: string;
  toolCallId?: string;
  tool: string;
  args: Record<string, unknown>;
  canonicalArgs: string;
  createdAt: string;
  db?: Db;
  resolve: (approved: boolean) => void;
  timer: ReturnType<typeof setTimeout>;
  cleanupSignal?: () => void;
}

// In-memory pending interactive requests: one-use, timed out, bound to run.
const pendingApprovals = new Map<string, PendingApproval>();

/**
 * Record an exact pre-approval into the authoritative v3 store.
 * Fails closed for unknown capabilities. Does not store unredacted canonical args
 * in the legacy tool_approvals table.
 */
export function recordApproval(
  db: Db,
  serverUuid: string,
  runId: string,
  tool: string,
  args: Record<string, unknown>,
  meta?: { serverId?: string; sessionId?: string | null; toolCallId?: string | null; ttlMs?: number }
): string {
  const cap = getCapability(tool);
  if (!cap) {
    throw new Error(`unsupported capability: ${tool}`);
  }
  const id = crypto.randomUUID();
  createOperationApproval(db, {
    id,
    serverUuid,
    serverId: meta?.serverId,
    sessionId: meta?.sessionId,
    runId,
    toolCallId: meta?.toolCallId,
    toolName: tool,
    args,
    status: "approved",
    ttlMs: meta?.ttlMs,
  });
  return id;
}

/**
 * Record and immediately consume an auto-approval for a live run operating in
 * `autonomous` permission mode. Fails closed on unknown capabilities, missing
 * runId, or DB persistence errors.
 */
export function autoApproveForRun(
  db: Db | undefined,
  input: {
    serverUuid: string;
    serverId?: string;
    sessionId?: string;
    runId: string;
    toolCallId?: string;
    tool: string;
    args: Record<string, unknown>;
  }
): boolean {
  if (!db || !input.runId?.trim() || !input.serverUuid?.trim()) return false;
  const cap = getCapability(input.tool);
  if (!cap) return false;
  // High-blast-radius destructive_remote actions always require explicit operator approval.
  if (cap.risk === "destructive_remote") return false;
  try {
    const id = crypto.randomUUID();
    createOperationApproval(db, {
      id,
      serverUuid: input.serverUuid,
      serverId: input.serverId,
      sessionId: input.sessionId,
      runId: input.runId,
      toolCallId: input.toolCallId,
      toolName: input.tool,
      args: input.args,
      status: "pending",
    });
    return resolveOperationApproval(db, id, "approved", { consumeImmediately: true });
  } catch {
    return false;
  }
}

/**
 * Consume an exact approval for (server_uuid, run_id, tool, canonical_args).
 * Checks authoritative operation_approvals first; falls back to legacy
 * tool_approvals strictly for pre-existing rows created before schema v3.
 */
export function consumeApproval(
  db: Db,
  serverUuid: string,
  runId: string,
  tool: string,
  args: Record<string, unknown>
): boolean {
  if (!runId?.trim() || !serverUuid?.trim() || !getCapability(tool)) return false;
  const now = new Date().toISOString();

  if (consumeOperationApproval(db, { serverUuid, runId, toolName: tool, args, nowIso: now })) {
    return true;
  }

  // Pre-v3 rows have no expires_at. Apply the same lifetime as a pre-approval.
  const canonical = canonicalizeArgs(args);
  const cutoff = new Date(Date.parse(now) - PREAPPROVAL_TTL_MS).toISOString();
  return (
    db
      .query(`UPDATE tool_approvals SET consumed_at = ? WHERE id = (
        SELECT id FROM tool_approvals
        WHERE server_uuid = ? AND run_id = ? AND tool = ? AND canonical_args = ?
          AND consumed_at IS NULL AND created_at > ? AND created_at <= ?
        ORDER BY created_at LIMIT 1
      ) AND consumed_at IS NULL`)
      .run(now, serverUuid, runId, tool, canonical, cutoff, now).changes === 1
  );
}

export interface InteractiveApprovalMeta {
  db?: Db;
  sessionId?: string;
  serverId?: string;
  toolCallId?: string;
  signal?: AbortSignal;
}

function finalizePending(
  pending: PendingApproval,
  approved: boolean,
  outcome: "approved" | "denied" | "expired" | "cancelled",
  dbOverride?: Db
): { ok: boolean; reason?: string } {
  let effectiveApproved = approved;
  let result: { ok: boolean; reason?: string } = { ok: true };
  const targetDb = dbOverride ?? pending.db;
  if (targetDb) {
    try {
      const updated = resolveOperationApproval(targetDb, pending.id, outcome, {
        consumeImmediately: outcome === "approved",
      });
      if (!updated && outcome === "approved" && pending.db) {
        effectiveApproved = false;
        result = { ok: false, reason: "durable approval record expired or is no longer pending" };
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      effectiveApproved = false;
      result = { ok: false, reason: `failed to persist approval resolution: ${msg}` };
    }
  }

  clearTimeout(pending.timer);
  pending.cleanupSignal?.();
  pendingApprovals.delete(pending.id);
  emitAgentEvent({
    type: "agent:approval_resolved",
    taskId: pending.runId,
    sessionId: pending.sessionId,
    runId: pending.runId,
    approvalId: pending.id,
    approved: effectiveApproved,
  });
  pending.resolve(effectiveApproved);
  return result;
}

/**
 * Interactive approval request during a live turn.
 * Emits agent:approval_request, pauses turn until operator grants or denies via IPC.
 * Fails closed immediately for unknown capabilities, already-aborted signals, or DB errors.
 */
export async function requestInteractiveApproval(
  serverUuid: string,
  runId: string,
  tool: string,
  args: Record<string, unknown>,
  timeoutMs = 60_000,
  meta?: InteractiveApprovalMeta
): Promise<boolean> {
  if (!meta?.db || meta.signal?.aborted || !runId?.trim() || !serverUuid?.trim() || !getCapability(tool)) return false;

  const id = crypto.randomUUID();
  const canonical = canonicalizeArgs(args);
  const now = new Date().toISOString();

  try {
    createOperationApproval(meta.db, {
      id,
      serverUuid,
      serverId: meta.serverId,
      sessionId: meta.sessionId,
      runId,
      toolCallId: meta.toolCallId,
      toolName: tool,
      args,
      status: "pending",
      ttlMs: timeoutMs,
    });
  } catch {
    return false;
  }

  return new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => {
      const pending = pendingApprovals.get(id);
      if (pending) finalizePending(pending, false, "expired");
    }, timeoutMs);

    const entry: PendingApproval = {
      id,
      serverUuid,
      serverId: meta?.serverId,
      sessionId: meta?.sessionId,
      runId,
      toolCallId: meta?.toolCallId,
      tool,
      args,
      canonicalArgs: canonical,
      createdAt: now,
      db: meta?.db,
      resolve,
      timer,
    };

    if (meta?.signal) {
      const onAbort = () => {
        const pending = pendingApprovals.get(id);
        if (pending) finalizePending(pending, false, "cancelled");
      };
      meta.signal.addEventListener("abort", onAbort, { once: true });
      entry.cleanupSignal = () => meta.signal?.removeEventListener("abort", onAbort);
    }

    pendingApprovals.set(id, entry);

    emitAgentEvent({
      type: "agent:approval_request",
      taskId: runId,
      sessionId: meta?.sessionId,
      approvalId: id,
      serverUuid,
      serverId: meta?.serverId,
      runId,
      tool,
      argsPreview: canonical.slice(0, 300),
      args,
    });
  });
}

/** Grant a pending approval from the operator (via authed IPC). */
export function grantPendingApproval(
  id: string,
  db?: Db,
  expected?: { serverUuid?: string; runId?: string; tool?: string; args?: Record<string, unknown> }
): { ok: boolean; reason?: string } {
  const pending = pendingApprovals.get(id);
  if (!pending) return { ok: false, reason: "pending approval not found or expired" };

  if (expected) {
    if (expected.serverUuid && expected.serverUuid !== pending.serverUuid) {
      return { ok: false, reason: "server target mismatch" };
    }
    if (expected.runId && expected.runId !== pending.runId) {
      return { ok: false, reason: "run identity mismatch" };
    }
    if (expected.tool && expected.tool !== pending.tool) {
      return { ok: false, reason: "tool name mismatch" };
    }
    if (expected.args && canonicalizeArgs(expected.args) !== pending.canonicalArgs) {
      return { ok: false, reason: "tool arguments mismatch" };
    }
  }

  return finalizePending(pending, true, "approved", db);
}

/** Deny a pending approval from the operator (via authed IPC). */
export function denyPendingApproval(id: string, db?: Db): boolean {
  const pending = pendingApprovals.get(id);
  if (!pending) return false;

  const res = finalizePending(pending, false, "denied", db);
  if (!res.ok) throw new Error(res.reason ?? "failed to persist approval denial");
  return true;
}

/** Cancel every approval still waiting for a run (turn ended or stopped). */
export function denyPendingForRun(runId: string, db?: Db): number {
  let n = 0;
  for (const p of [...pendingApprovals.values()]) {
    if (p.runId === runId) {
      finalizePending(p, false, "cancelled", db);
      n++;
    }
  }
  return n;
}

/** List currently pending approvals (for operator inspection). */
export function listPendingApprovals(): Array<{
  id: string;
  serverUuid: string;
  serverId?: string;
  sessionId?: string;
  runId: string;
  toolCallId?: string;
  tool: string;
  args: Record<string, unknown>;
  createdAt: string;
}> {
  return Array.from(pendingApprovals.values()).map((p) => ({
    id: p.id,
    serverUuid: p.serverUuid,
    ...(p.serverId ? { serverId: p.serverId } : {}),
    ...(p.sessionId ? { sessionId: p.sessionId } : {}),
    runId: p.runId,
    ...(p.toolCallId ? { toolCallId: p.toolCallId } : {}),
    tool: p.tool,
    args: p.args,
    createdAt: p.createdAt,
  }));
}

/** Testing helper: clear all pending in-memory state. */
export function resetPendingApprovals(): void {
  for (const p of pendingApprovals.values()) {
    clearTimeout(p.timer);
    p.cleanupSignal?.();
    p.resolve(false);
  }
  pendingApprovals.clear();
}
