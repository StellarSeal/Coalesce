// Exact-call approval module: server + run + tool + canonical arguments.
// Enforces one-use, argument-bound, server-bound approval before remote mutations.

import type { Db } from "../db";
import { emitAgentEvent } from "./events";

export interface PendingApproval {
  id: string;
  serverUuid: string;
  serverId?: string;
  sessionId?: string;
  runId: string;
  tool: string;
  args: Record<string, unknown>;
  canonicalArgs: string;
  createdAt: string;
  resolve: (approved: boolean) => void;
  timer: ReturnType<typeof setTimeout>;
  cleanupSignal?: () => void;
}

// In-memory pending interactive requests: one-use, timed out, bound to run.
const pendingApprovals = new Map<string, PendingApproval>();

/**
 * Deterministic canonical JSON serialization: recursive object key sorting.
 * Ensures argument matching is independent of property insertion order.
 */
export function canonicalizeArgs(args: Record<string, unknown>): string {
  const sortVal = (val: unknown): unknown => {
    if (val === null || typeof val !== "object") return val;
    if (Array.isArray(val)) return val.map(sortVal);
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(val as Record<string, unknown>).sort()) {
      sorted[key] = sortVal((val as Record<string, unknown>)[key]);
    }
    return sorted;
  };
  return JSON.stringify(sortVal(args));
}

/**
 * Record an exact pre-approval into the database.
 * Matches (server_uuid, run_id, tool, canonical_args). One-use once consumed.
 */
export function recordApproval(
  db: Db,
  serverUuid: string,
  runId: string,
  tool: string,
  args: Record<string, unknown>
): string {
  const id = crypto.randomUUID();
  const canonical = canonicalizeArgs(args);
  const now = new Date().toISOString();
  db.query(
    "INSERT INTO tool_approvals (id, server_uuid, run_id, tool, canonical_args, created_at) VALUES (?, ?, ?, ?, ?, ?)"
  ).run(id, serverUuid, runId, tool, canonical, now);
  return id;
}

/**
 * Consume an exact approval for (server_uuid, run_id, tool, canonical_args).
 * Returns true if an unconsumed approval existed and was consumed; false otherwise.
 */
export function consumeApproval(
  db: Db,
  serverUuid: string,
  runId: string,
  tool: string,
  args: Record<string, unknown>
): boolean {
  const canonical = canonicalizeArgs(args);
  const row = db
    .query(
      "SELECT id FROM tool_approvals WHERE server_uuid = ? AND run_id = ? AND tool = ? AND canonical_args = ? AND consumed_at IS NULL LIMIT 1"
    )
    .get(serverUuid, runId, tool, canonical) as { id: string } | null;

  if (!row) return false;

  const now = new Date().toISOString();
  db.query("UPDATE tool_approvals SET consumed_at = ? WHERE id = ?").run(now, row.id);
  return true;
}

export interface InteractiveApprovalMeta {
  sessionId?: string;
  serverId?: string;
  signal?: AbortSignal;
}

function finalizePending(pending: PendingApproval, approved: boolean): void {
  clearTimeout(pending.timer);
  pending.cleanupSignal?.();
  pendingApprovals.delete(pending.id);
  emitAgentEvent({
    type: "agent:approval_resolved",
    taskId: pending.runId,
    sessionId: pending.sessionId,
    runId: pending.runId,
    approvalId: pending.id,
    approved,
  });
  pending.resolve(approved);
}

/**
 * Interactive approval request during a live turn.
 * Emits agent:approval_request, pauses turn until operator grants or denies via IPC.
 */
export async function requestInteractiveApproval(
  serverUuid: string,
  runId: string,
  tool: string,
  args: Record<string, unknown>,
  timeoutMs = 60_000,
  meta?: InteractiveApprovalMeta
): Promise<boolean> {
  if (meta?.signal?.aborted) return false;
  const id = crypto.randomUUID();
  const canonical = canonicalizeArgs(args);
  const now = new Date().toISOString();

  return new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => {
      const pending = pendingApprovals.get(id);
      if (pending) finalizePending(pending, false);
    }, timeoutMs);

    const entry: PendingApproval = {
      id,
      serverUuid,
      serverId: meta?.serverId,
      sessionId: meta?.sessionId,
      runId,
      tool,
      args,
      canonicalArgs: canonical,
      createdAt: now,
      resolve,
      timer,
    };

    if (meta?.signal) {
      const onAbort = () => {
        const pending = pendingApprovals.get(id);
        if (pending) finalizePending(pending, false);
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

  if (db) {
    // Record into DB as consumed for durable audit
    const now = new Date().toISOString();
    try {
      db.query(
        "INSERT INTO tool_approvals (id, server_uuid, run_id, tool, canonical_args, consumed_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)"
      ).run(pending.id, pending.serverUuid, pending.runId, pending.tool, pending.canonicalArgs, now, pending.createdAt);
    } catch {
      // ignore insert conflict if test uses mocked DB
    }
  }

  finalizePending(pending, true);
  return { ok: true };
}

/** Deny a pending approval from the operator (via authed IPC). */
export function denyPendingApproval(id: string): boolean {
  const pending = pendingApprovals.get(id);
  if (!pending) return false;

  finalizePending(pending, false);
  return true;
}

/** Deny every approval still waiting for a run (turn ended or stopped). */
export function denyPendingForRun(runId: string): number {
  let n = 0;
  for (const p of [...pendingApprovals.values()]) {
    if (p.runId === runId && denyPendingApproval(p.id)) n++;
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
