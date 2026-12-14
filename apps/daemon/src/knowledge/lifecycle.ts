// Knowledge bank lifecycle: candidate -> reviewed -> published transitions, claim review, and ops-log writer.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import type {
  KnowledgeClaim,
  KnowledgeClaimStatus,
  KnowledgeDocument,
  KnowledgeStatus,
} from "@coalesce/shared";
import type { Db } from "../db";
import { decryptField, encryptField } from "../security/envelope";
import { redact } from "../security/redact";
import { getKnowledgeDocument } from "./bank";
import { ensureKnowledgeLayout } from "./layout";

const ALLOWED_TRANSITIONS: Record<KnowledgeStatus, KnowledgeStatus[]> = {
  candidate: ["reviewed", "archived"],
  reviewed: ["published", "candidate", "archived"],
  published: ["reviewed", "archived"],
  archived: ["candidate"],
};

export interface OpsLogEntry {
  action: string;
  summary: string;
  actor?: string;
  timestamp?: string;
}

/** Read and decrypt `<workspace>/knowledge/ops-log.md`. */
export function readOpsLog(workspacePath: string): string {
  const layout = ensureKnowledgeLayout(workspacePath);
  if (!existsSync(layout.opsLogPath)) return "";
  return decryptField(readFileSync(layout.opsLogPath, "utf8"), "knowledge.ops_log");
}

/** Append a timestamped, secret-redacted entry to `<workspace>/knowledge/ops-log.md` (stored encrypted on disk). */
export function appendOpsLog(workspacePath: string, entry: OpsLogEntry): string {
  const layout = ensureKnowledgeLayout(workspacePath);
  const ts = entry.timestamp ?? new Date().toISOString();
  const actor = redact((entry.actor || "operator").trim());
  const action = redact(entry.action.trim());
  const summary = redact(entry.summary.trim()).replaceAll(/\r?\n/g, " ");
  const line = `- **${ts}** \`${action}\` (${actor}): ${summary}\n`;
  const existing = readOpsLog(workspacePath);
  const next = existing.endsWith("\n") || existing.length === 0 ? `${existing}${line}` : `${existing}\n${line}`;
  writeFileSync(layout.opsLogPath, encryptField(next, "knowledge.ops_log"), { encoding: "utf8", mode: 0o600 });
  return line;
}

export interface TransitionOptions {
  workspacePath?: string;
  actor?: string;
}

/** Transition a knowledge document across lifecycle states, rejecting disallowed jumps. */
export function transitionKnowledgeStatus(
  db: Db,
  serverUuid: string,
  idOrPath: string,
  nextStatus: KnowledgeStatus,
  opts: TransitionOptions = {}
): KnowledgeDocument {
  const existing = getKnowledgeDocument(db, serverUuid, idOrPath);
  if (!existing) {
    throw new Error(`knowledge document not found: '${idOrPath}'`);
  }
  if (existing.status === nextStatus) {
    return existing;
  }
  const allowed = ALLOWED_TRANSITIONS[existing.status] ?? [];
  if (!allowed.includes(nextStatus)) {
    throw new Error(`cannot transition knowledge doc from '${existing.status}' to '${nextStatus}'`);
  }
  const now = new Date().toISOString();
  const reviewedAt = nextStatus === "reviewed" || nextStatus === "published" ? now : existing.reviewedAt;
  db.query(
    `UPDATE knowledge_documents SET status = ?, updated_at = ?, reviewed_at = ? WHERE id = ? AND server_uuid = ?`
  ).run(nextStatus, now, reviewedAt, existing.id, serverUuid);

  if (nextStatus === "published" && opts.workspacePath) {
    appendOpsLog(opts.workspacePath, {
      action: "knowledge.publish",
      actor: opts.actor ?? "operator",
      summary: `Published ${existing.path} (${existing.title})`,
      timestamp: now,
    });
  }

  return getKnowledgeDocument(db, serverUuid, existing.id)!;
}

/** Mark an extracted knowledge claim as `verified`, `rejected`, or `candidate`. */
export function reviewKnowledgeClaim(
  db: Db,
  serverUuid: string,
  claimId: number,
  status: KnowledgeClaimStatus
): KnowledgeClaim | null {
  const existing = db
    .query("SELECT id FROM knowledge_claims WHERE id = ? AND server_uuid = ?")
    .get(claimId, serverUuid) as { id: number } | null;
  if (!existing) return null;
  const now = new Date().toISOString();
  const reviewedAt = status === "candidate" ? null : now;
  db.query("UPDATE knowledge_claims SET status = ?, reviewed_at = ? WHERE id = ? AND server_uuid = ?").run(
    status,
    reviewedAt,
    claimId,
    serverUuid
  );
  const row = db
    .query("SELECT * FROM knowledge_claims WHERE id = ? AND server_uuid = ?")
    .get(claimId, serverUuid) as {
    id: number;
    doc_id: string;
    server_uuid: string;
    tag: KnowledgeClaim["tag"];
    confidence: number;
    statement: string;
    evidence_ref: string | null;
    status: KnowledgeClaimStatus;
    created_at: string;
    reviewed_at: string | null;
  };
  return {
    id: row.id,
    docId: row.doc_id,
    serverUuid: row.server_uuid,
    tag: row.tag,
    confidence: row.confidence,
    statement: decryptField(row.statement, "knowledge_claims.statement"),
    evidenceRef: row.evidence_ref,
    status: row.status,
    createdAt: row.created_at,
    reviewedAt: row.reviewed_at,
  };
}

/** Delete a knowledge document and its claims + FTS5 index row atomically. */
export function deleteKnowledgeDocument(db: Db, serverUuid: string, idOrPath: string): boolean {
  return db.transaction(() => {
    const existing = getKnowledgeDocument(db, serverUuid, idOrPath);
    if (!existing) return false;
    db.query("DELETE FROM knowledge_claims WHERE doc_id = ? AND server_uuid = ?").run(existing.id, serverUuid);
    db.query("DELETE FROM knowledge_documents_fts WHERE doc_id = ? AND server_uuid = ?").run(existing.id, serverUuid);
    return (
      db.query("DELETE FROM knowledge_documents WHERE id = ? AND server_uuid = ?").run(existing.id, serverUuid)
        .changes > 0
    );
  })();
}
