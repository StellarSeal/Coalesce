// Durable operation approval & audit event store (schema v3).
// Binds approvals and audit entries to canonical serverId, sessionId, runId,
// toolCallId, capabilityId, original toolName, and SHA-256 args digest.

import { createHash } from "node:crypto";
import type { Db } from "../db";
import { getServer } from "../db/queries";
import { decryptField, decryptNullableField, encryptField, encryptNullableField } from "../security/envelope";
import { redact, redactToolArguments } from "../security/redact";
import { getCapability } from "./registry";

export type ApprovalStatus =
  | "pending"
  | "approved"
  | "denied"
  | "expired"
  | "cancelled"
  | "consumed";

export interface OperationApprovalRecord {
  id: string;
  serverUuid: string;
  serverId: string;
  sessionId: string | null;
  runId: string;
  toolCallId: string | null;
  capabilityId: string;
  toolName: string;
  argsDigest: string;
  argsRedacted: string;
  status: ApprovalStatus;
  createdAt: string;
  expiresAt: string;
  resolvedAt: string | null;
  consumedAt: string | null;
}

export interface AuditEventRecord {
  id: number;
  serverUuid: string;
  serverId: string;
  sessionId: string | null;
  runId: string | null;
  toolCallId: string | null;
  capabilityId: string | null;
  toolName: string | null;
  eventType: string;
  outcome: string;
  detail: string | null;
  createdAt: string;
}

/**
 * Deterministic canonical JSON serialization: recursive object key sorting.
 * Ensures argument matching and digests are independent of insertion order.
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

export function argsDigest(args: Record<string, unknown>): string {
  return createHash("sha256").update(canonicalizeArgs(args)).digest("hex");
}

function toApprovalRecord(r: Record<string, unknown>): OperationApprovalRecord {
  return {
    id: String(r.id),
    serverUuid: String(r.server_uuid),
    serverId: String(r.server_id),
    sessionId: (r.session_id as string | null) ?? null,
    runId: String(r.run_id),
    toolCallId: (r.tool_call_id as string | null) ?? null,
    capabilityId: String(r.capability_id),
    toolName: String(r.tool_name),
    argsDigest: String(r.args_digest),
    argsRedacted: decryptField(String(r.args_redacted), "operation_approvals.args_redacted"),
    status: r.status as ApprovalStatus,
    createdAt: String(r.created_at),
    expiresAt: String(r.expires_at),
    resolvedAt: (r.resolved_at as string | null) ?? null,
    consumedAt: (r.consumed_at as string | null) ?? null,
  };
}

function toAuditRecord(r: Record<string, unknown>): AuditEventRecord {
  return {
    id: Number(r.id),
    serverUuid: String(r.server_uuid),
    serverId: String(r.server_id),
    sessionId: (r.session_id as string | null) ?? null,
    runId: (r.run_id as string | null) ?? null,
    toolCallId: (r.tool_call_id as string | null) ?? null,
    capabilityId: (r.capability_id as string | null) ?? null,
    toolName: (r.tool_name as string | null) ?? null,
    eventType: String(r.event_type),
    outcome: String(r.outcome),
    detail: decryptNullableField((r.detail as string | null) ?? null, "audit_events.detail"),
    createdAt: String(r.created_at),
  };
}

export interface RecordAuditEventInput {
  serverUuid: string;
  serverId?: string;
  sessionId?: string | null;
  runId?: string | null;
  toolCallId?: string | null;
  capabilityId?: string | null;
  toolName?: string | null;
  eventType: string;
  outcome: string;
  detail?: string | null;
  createdAt?: string;
}

export function recordAuditEvent(db: Db, input: RecordAuditEventInput): void {
  const serverId = input.serverId || getServer(db, input.serverUuid)?.serverId || input.serverUuid;
  const createdAt = input.createdAt ?? new Date().toISOString();
  const detail = input.detail != null ? redact(input.detail).slice(0, 4000) : null;
  db.query(
    `INSERT INTO audit_events
       (server_uuid, server_id, session_id, run_id, tool_call_id, capability_id, tool_name, event_type, outcome, detail, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    input.serverUuid,
    serverId,
    input.sessionId ?? null,
    input.runId ?? null,
    input.toolCallId ?? null,
    input.capabilityId ?? null,
    input.toolName ?? null,
    input.eventType,
    input.outcome,
    encryptNullableField(detail, "audit_events.detail"),
    createdAt
  );
}

export function listAuditEvents(
  db: Db,
  filter: { serverId?: string; runId?: string; limit?: number } = {}
): AuditEventRecord[] {
  const clauses: string[] = [];
  const params: (string | number)[] = [];
  if (filter.serverId) {
    clauses.push("server_id = ?");
    params.push(filter.serverId);
  }
  if (filter.runId) {
    clauses.push("run_id = ?");
    params.push(filter.runId);
  }
  const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
  const limit = Math.max(1, Math.min(Math.trunc(filter.limit ?? 100), 500));
  params.push(limit);
  const rows = db
    .query(`SELECT * FROM audit_events ${where} ORDER BY id DESC LIMIT ?`)
    .all(...params) as Record<string, unknown>[];
  return rows.map(toAuditRecord);
}

export interface CreateOperationApprovalInput {
  id?: string;
  serverUuid: string;
  serverId?: string;
  sessionId?: string | null;
  runId: string;
  toolCallId?: string | null;
  toolName: string;
  args: Record<string, unknown>;
  status?: "pending" | "approved";
  ttlMs?: number;
  nowMs?: number;
}

export const PREAPPROVAL_TTL_MS = 300_000;

export function createOperationApproval(
  db: Db,
  input: CreateOperationApprovalInput
): OperationApprovalRecord {
  const cap = getCapability(input.toolName);
  if (!cap) {
    throw new Error(`unsupported capability: ${input.toolName}`);
  }
  const id = input.id ?? crypto.randomUUID();
  const status = input.status ?? "pending";
  const nowMs = input.nowMs ?? Date.now();
  const ttlMs = input.ttlMs ?? (status === "pending" ? 60_000 : PREAPPROVAL_TTL_MS);
  const createdAt = new Date(nowMs).toISOString();
  const expiresAt = new Date(nowMs + ttlMs).toISOString();
  const canonical = canonicalizeArgs(input.args);
  const digest = createHash("sha256").update(canonical).digest("hex");
  const argsRedacted = redactToolArguments(canonical);
  const serverId = input.serverId || getServer(db, input.serverUuid)?.serverId || input.serverUuid;

  db.transaction(() => {
    db.query(
      `INSERT INTO operation_approvals
         (id, server_uuid, server_id, session_id, run_id, tool_call_id, capability_id, tool_name, args_digest, args_redacted, status, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      id,
      input.serverUuid,
      serverId,
      input.sessionId ?? null,
      input.runId,
      input.toolCallId ?? null,
      cap.id,
      input.toolName,
      digest,
      encryptField(argsRedacted, "operation_approvals.args_redacted"),
      status,
      createdAt,
      expiresAt
    );
    recordAuditEvent(db, {
      serverUuid: input.serverUuid,
      serverId,
      sessionId: input.sessionId ?? null,
      runId: input.runId,
      toolCallId: input.toolCallId ?? null,
      capabilityId: cap.id,
      toolName: input.toolName,
      eventType: "approval",
      outcome: status,
      detail: argsRedacted,
      createdAt,
    });
  })();

  return {
    id,
    serverUuid: input.serverUuid,
    serverId,
    sessionId: input.sessionId ?? null,
    runId: input.runId,
    toolCallId: input.toolCallId ?? null,
    capabilityId: cap.id,
    toolName: input.toolName,
    argsDigest: digest,
    argsRedacted,
    status,
    createdAt,
    expiresAt,
    resolvedAt: null,
    consumedAt: null,
  };
}

export function resolveOperationApproval(
  db: Db,
  id: string,
  outcome: "approved" | "denied" | "expired" | "cancelled",
  options?: { consumeImmediately?: boolean }
): boolean {
  return db.transaction(() => {
    const row = db
      .query("SELECT * FROM operation_approvals WHERE id = ?")
      .get(id) as Record<string, unknown> | null;
    if (!row) return false;
    const now = new Date().toISOString();
    // A delayed timer cannot extend a pending approval. Resolve and audit the
    // expiry in this transaction, even when the operator clicks Grant first.
    const expired = outcome === "approved" && !(Date.parse(String(row.expires_at)) > Date.parse(now));
    const finalStatus: ApprovalStatus = expired ? "expired" :
      outcome === "approved" && options?.consumeImmediately ? "consumed" : outcome;
    const changes =
      finalStatus === "consumed"
        ? db
            .query(
              "UPDATE operation_approvals SET status = 'consumed', resolved_at = ?, consumed_at = ? WHERE id = ? AND status = 'pending'"
            )
            .run(now, now, id).changes
        : db
            .query(
              "UPDATE operation_approvals SET status = ?, resolved_at = ? WHERE id = ? AND status = 'pending'"
            )
            .run(finalStatus, now, id).changes;
    if (changes !== 1) return false;
    recordAuditEvent(db, {
      serverUuid: String(row.server_uuid),
      serverId: String(row.server_id),
      sessionId: (row.session_id as string | null) ?? null,
      runId: String(row.run_id),
      toolCallId: (row.tool_call_id as string | null) ?? null,
      capabilityId: String(row.capability_id),
      toolName: String(row.tool_name),
      eventType: "approval",
      outcome: finalStatus,
      detail: decryptField(String(row.args_redacted), "operation_approvals.args_redacted"),
      createdAt: now,
    });
    return !expired;
  })();
}

export function consumeOperationApproval(
  db: Db,
  input: {
    serverUuid: string;
    runId: string;
    toolName: string;
    args: Record<string, unknown>;
    nowIso?: string;
  }
): boolean {
  const cap = getCapability(input.toolName);
  if (!cap) return false;
  const digest = argsDigest(input.args);
  const now = input.nowIso ?? new Date().toISOString();

  return db.transaction(() => {
    const row = db
      .query(
        `SELECT * FROM operation_approvals
         WHERE server_uuid = ? AND run_id = ? AND capability_id = ? AND args_digest = ?
           AND status = 'approved' AND expires_at > ?
         ORDER BY created_at ASC LIMIT 1`
      )
      .get(input.serverUuid, input.runId, cap.id, digest, now) as Record<string, unknown> | null;
    if (!row) return false;
    const changes = db
      .query(
        "UPDATE operation_approvals SET status = 'consumed', consumed_at = ? WHERE id = ? AND status = 'approved'"
      )
      .run(now, String(row.id)).changes;
    if (changes !== 1) return false;
    recordAuditEvent(db, {
      serverUuid: String(row.server_uuid),
      serverId: String(row.server_id),
      sessionId: (row.session_id as string | null) ?? null,
      runId: String(row.run_id),
      toolCallId: (row.tool_call_id as string | null) ?? null,
      capabilityId: cap.id,
      toolName: input.toolName,
      eventType: "approval",
      outcome: "consumed",
      detail: decryptField(String(row.args_redacted), "operation_approvals.args_redacted"),
      createdAt: now,
    });
    return true;
  })();
}

export function listOperationApprovals(
  db: Db,
  filter: { serverId?: string; runId?: string; status?: ApprovalStatus; limit?: number } = {}
): OperationApprovalRecord[] {
  const clauses: string[] = [];
  const params: (string | number)[] = [];
  if (filter.serverId) {
    clauses.push("server_id = ?");
    params.push(filter.serverId);
  }
  if (filter.runId) {
    clauses.push("run_id = ?");
    params.push(filter.runId);
  }
  if (filter.status) {
    clauses.push("status = ?");
    params.push(filter.status);
  }
  const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
  const limit = Math.max(1, Math.min(Math.trunc(filter.limit ?? 100), 500));
  params.push(limit);
  const rows = db
    .query(`SELECT * FROM operation_approvals ${where} ORDER BY created_at DESC LIMIT ?`)
    .all(...params) as Record<string, unknown>[];
  return rows.map(toApprovalRecord);
}
