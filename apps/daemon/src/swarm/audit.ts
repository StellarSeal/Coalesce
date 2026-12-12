// Deterministic evidence audit & human review gate for swarm knowledge candidates.

import type { KnowledgeDocument, SwarmAuditReport } from "@coalesce/shared";
import type { Db } from "../db";
import { getKnowledgeDocument, listKnowledgeClaims, listKnowledgeDocuments } from "../knowledge/bank";
import { reviewKnowledgeClaim, transitionKnowledgeStatus } from "../knowledge/lifecycle";

const SECRET_LEAK_RE = /\b(?:ptl[ac]_[A-Za-z0-9]{16,}|sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,})\b/;

export interface AuditSwarmOptions {
  sourceRef?: string;
  docIds?: string[];
}

export function auditSwarmCandidates(
  db: Db,
  serverUuid: string,
  opts: AuditSwarmOptions = {}
): SwarmAuditReport {
  let docs: KnowledgeDocument[];
  if (opts.docIds && opts.docIds.length > 0) {
    docs = opts.docIds
      .map((id) => getKnowledgeDocument(db, serverUuid, id))
      .filter((d): d is KnowledgeDocument => d !== null);
  } else {
    docs = listKnowledgeDocuments(db, serverUuid, { status: "candidate", includeSensitive: true });
    if (opts.sourceRef) {
      docs = docs.filter((d) => d.sourceRef === opts.sourceRef);
    }
  }

  const blockers: string[] = [];
  const warnings: string[] = [];
  const byHash = new Map<string, string[]>();
  const docIds = docs.map((d) => d.id);
  let claimCount = 0;

  for (const doc of docs) {
    if (doc.contentRedacted.trim().length < 20) {
      blockers.push(`doc '${doc.path}' content is too short (<20 chars)`);
    }
    if (SECRET_LEAK_RE.test(doc.contentRedacted)) {
      blockers.push(`doc '${doc.path}' contains unredacted credential pattern`);
    }

    const list = byHash.get(doc.contentHash) ?? [];
    list.push(doc.path);
    byHash.set(doc.contentHash, list);

    const claims = listKnowledgeClaims(db, serverUuid, doc.id);
    claimCount += claims.length;
    if (claims.length === 0) {
      warnings.push(`doc '${doc.path}' has no extracted [observed]/[owner]/[inferred] claims`);
    }
  }

  const duplicatePaths: string[][] = [];
  for (const paths of byHash.values()) {
    if (paths.length > 1) {
      duplicatePaths.push(paths.sort());
      warnings.push(`duplicate content across: ${paths.sort().join(", ")}`);
    }
  }

  return {
    passed: blockers.length === 0,
    docCount: docs.length,
    claimCount,
    docIds,
    blockers,
    warnings,
    duplicatePaths,
  };
}

export interface ApproveSwarmBatchOptions {
  workspacePath?: string;
  actor?: string;
  publish?: boolean;
  verifyObservedClaims?: boolean;
  force?: boolean;
}

export interface ApproveSwarmBatchResult {
  audit: SwarmAuditReport;
  promoted: KnowledgeDocument[];
  verifiedClaims: number;
}

export function approveSwarmBatch(
  db: Db,
  serverUuid: string,
  docIds: string[],
  opts: ApproveSwarmBatchOptions = {}
): ApproveSwarmBatchResult {
  const audit = auditSwarmCandidates(db, serverUuid, { docIds });
  if (!audit.passed && !opts.force) {
    throw new Error(`swarm audit blocked promotion: ${audit.blockers.join("; ")}`);
  }

  const promoted: KnowledgeDocument[] = [];
  let verifiedClaims = 0;

  for (const id of audit.docIds) {
    let doc = getKnowledgeDocument(db, serverUuid, id);
    if (!doc) continue;
    if (doc.status === "candidate") {
      doc = transitionKnowledgeStatus(db, serverUuid, id, "reviewed", {
        workspacePath: opts.workspacePath,
        actor: opts.actor ?? "operator",
      });
    }
    if (opts.publish && doc.status === "reviewed") {
      doc = transitionKnowledgeStatus(db, serverUuid, id, "published", {
        workspacePath: opts.workspacePath,
        actor: opts.actor ?? "operator",
      });
    }
    if (opts.verifyObservedClaims) {
      const claims = listKnowledgeClaims(db, serverUuid, id);
      for (const claim of claims) {
        if (claim.tag === "observed" && claim.status === "candidate") {
          reviewKnowledgeClaim(db, serverUuid, claim.id, "verified");
          verifiedClaims++;
        }
      }
    }
    promoted.push(doc);
  }

  return { audit, promoted, verifiedClaims };
}

export interface RejectSwarmBatchResult {
  archivedDocIds: string[];
  rejectedClaims: number;
}

export function rejectSwarmBatch(
  db: Db,
  serverUuid: string,
  docIds: string[]
): RejectSwarmBatchResult {
  const archivedDocIds: string[] = [];
  let rejectedClaims = 0;

  for (const id of docIds) {
    const doc = getKnowledgeDocument(db, serverUuid, id);
    if (!doc) continue;
    if (doc.status !== "archived") {
      transitionKnowledgeStatus(db, serverUuid, id, "archived");
      archivedDocIds.push(doc.id);
    }
    const claims = listKnowledgeClaims(db, serverUuid, id);
    for (const claim of claims) {
      if (claim.status === "candidate") {
        reviewKnowledgeClaim(db, serverUuid, claim.id, "rejected");
        rejectedClaims++;
      }
    }
  }

  return { archivedDocIds, rejectedClaims };
}
