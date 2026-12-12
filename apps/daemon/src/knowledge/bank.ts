// Knowledge bank core: pseudonymization, claim extraction, FTS5 ingest & search, entities/relations.

import { createHash, createHmac, randomUUID } from "node:crypto";
import type {
  KnowledgeClaim,
  KnowledgeClaimStatus,
  KnowledgeClaimTag,
  KnowledgeClassification,
  KnowledgeDocument,
  KnowledgeFormat,
  KnowledgeScope,
  KnowledgeSearchHit,
  KnowledgeStatus,
} from "@coalesce/shared";
import type { Db } from "../db";
import { redact } from "../security/redact";

interface KnowledgeDocRow {
  id: string;
  server_uuid: string;
  server_id: string;
  path: string;
  title: string;
  format: KnowledgeFormat;
  scope: KnowledgeScope;
  classification: KnowledgeClassification;
  status: KnowledgeStatus;
  content_hash: string;
  content_redacted: string;
  source_ref: string | null;
  source_path: string | null;
  created_by: string;
  created_at: string;
  updated_at: string;
  reviewed_at: string | null;
}

interface KnowledgeClaimRow {
  id: number;
  doc_id: string;
  server_uuid: string;
  tag: KnowledgeClaimTag;
  confidence: number;
  statement: string;
  evidence_ref: string | null;
  status: KnowledgeClaimStatus;
  created_at: string;
  reviewed_at: string | null;
}

function toDoc(r: KnowledgeDocRow): KnowledgeDocument {
  return {
    id: r.id,
    serverUuid: r.server_uuid,
    serverId: r.server_id,
    path: r.path,
    title: r.title,
    format: r.format,
    scope: r.scope,
    classification: r.classification,
    status: r.status,
    contentHash: r.content_hash,
    contentRedacted: r.content_redacted,
    sourceRef: r.source_ref,
    sourcePath: r.source_path,
    createdBy: r.created_by,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    reviewedAt: r.reviewed_at,
  };
}

function toClaim(r: KnowledgeClaimRow): KnowledgeClaim {
  return {
    id: r.id,
    docId: r.doc_id,
    serverUuid: r.server_uuid,
    tag: r.tag,
    confidence: r.confidence,
    statement: r.statement,
    evidenceRef: r.evidence_ref,
    status: r.status,
    createdAt: r.created_at,
    reviewedAt: r.reviewed_at,
  };
}

export function normalizeDocPath(raw: string): string {
  const cleaned = raw.replaceAll("\\", "/").trim().replace(/^\.\//, "");
  if (!cleaned || cleaned.startsWith("/") || cleaned.includes("\0") || /^[a-zA-Z]:/.test(cleaned)) {
    throw new Error(`invalid knowledge doc path: '${raw}'`);
  }
  const parts = cleaned.split("/");
  if (parts.some((p) => p === "" || p === "." || p === "..")) {
    throw new Error(`invalid knowledge doc path: '${raw}'`);
  }
  return parts.join("/");
}

/** Deterministically pseudonymize an identifier (e.g. player IGN or UUID) into `P#####`. */
export function pseudonymizeIdentifier(salt: string, raw: string, prefix = "P"): string {
  const digest = createHmac("sha256", salt).update(raw.trim().toLowerCase()).digest();
  const num = digest.readUInt32BE(0) % 100000;
  return `${prefix}${String(num).padStart(5, "0")}`;
}

/** Replace known identifiers and tagged `player:`/`uuid:` values in text using local salt. */
export function pseudonymizeText(salt: string, text: string, knownNames: string[] = []): string {
  let out = text.replace(/\b(player|ign|uuid)\s*:\s*([A-Za-z0-9_-]{3,40})/gi, (_m, label, val) => {
    return `${label}:${pseudonymizeIdentifier(salt, val)}`;
  });
  for (const name of knownNames) {
    const trimmed = name.trim();
    if (!trimmed) continue;
    const escaped = trimmed.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const token = pseudonymizeIdentifier(salt, trimmed);
    out = out.replace(new RegExp(`\\b${escaped}\\b`, "gi"), token);
  }
  return out;
}

export interface ExtractedClaim {
  tag: KnowledgeClaimTag;
  confidence: number;
  statement: string;
}

const CLAIM_TAG_RE = /\[(observed|owner|inferred)(?:\s*[:=]\s*(0(?:\.\d+)?|1(?:\.0+)?))?\]/i;

const DEFAULT_CONFIDENCE: Record<KnowledgeClaimTag, number> = {
  owner: 0.95,
  observed: 0.85,
  inferred: 0.55,
};

/** Extract `[observed]`, `[owner]`, and `[inferred]` tagged claims from Markdown or prose. */
export function extractTaggedClaims(content: string): ExtractedClaim[] {
  const claims: ExtractedClaim[] = [];
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = CLAIM_TAG_RE.exec(line);
    if (!match) continue;
    const tag = match[1].toLowerCase() as KnowledgeClaimTag;
    const parsedConf = match[2] ? Number(match[2]) : DEFAULT_CONFIDENCE[tag];
    const confidence = Number.isFinite(parsedConf) ? Math.min(1, Math.max(0, parsedConf)) : DEFAULT_CONFIDENCE[tag];
    const statement = line
      .replace(/^[-*]\s+/, "")
      .replace(CLAIM_TAG_RE, "")
      .replace(/\s{2,}/g, " ")
      .trim();
    if (statement.length >= 6) {
      claims.push({ tag, confidence, statement });
    }
  }
  return claims;
}

/** Normalize structured dataset payloads while preserving readable text for FTS indexing. */
export function normalizeDatasetContent(format: KnowledgeFormat, raw: string): string {
  const stripped = raw.replace(/^\uFEFF/, "").replaceAll("\r\n", "\n");
  if (format === "json") {
    try {
      return JSON.stringify(JSON.parse(stripped), null, 2);
    } catch {
      return stripped;
    }
  }
  return stripped;
}

export interface UpsertKnowledgeDocumentInput {
  serverUuid: string;
  serverId?: string;
  path: string;
  title: string;
  format: KnowledgeFormat;
  scope: KnowledgeScope;
  classification?: KnowledgeClassification;
  status?: KnowledgeStatus;
  content: string;
  sourceRef?: string | null;
  sourcePath?: string | null;
  createdBy: string;
  salt?: string;
  pseudonymizeNames?: string[];
  extractClaims?: boolean;
}

export function upsertKnowledgeDocument(db: Db, input: UpsertKnowledgeDocumentInput): KnowledgeDocument {
  const normPath = normalizeDocPath(input.path);
  const normalized = normalizeDatasetContent(input.format, input.content);
  const withPseudonyms =
    input.salt ? pseudonymizeText(input.salt, normalized, input.pseudonymizeNames) : normalized;
  const contentRedacted = redact(withPseudonyms);
  const contentHash = createHash("sha256").update(contentRedacted, "utf8").digest("hex");
  const classification = input.classification ?? "operator_internal";
  const status = input.status ?? "candidate";
  const serverId = input.serverId ?? input.serverUuid;
  const now = new Date().toISOString();

  return db.transaction(() => {
    const existing = db
      .query("SELECT * FROM knowledge_documents WHERE server_uuid = ? AND path = ?")
      .get(input.serverUuid, normPath) as KnowledgeDocRow | null;

    let docId: string;
    const hashChanged = !existing || existing.content_hash !== contentHash;

    if (existing) {
      docId = existing.id;
      const reviewedAt = status === "reviewed" || status === "published" ? existing.reviewed_at ?? now : existing.reviewed_at;
      db.query(
        `UPDATE knowledge_documents
         SET server_id = ?, title = ?, format = ?, scope = ?, classification = ?, status = ?,
             content_hash = ?, content_redacted = ?, source_ref = ?, source_path = ?,
             updated_at = ?, reviewed_at = ?
         WHERE id = ?`
      ).run(
        serverId,
        input.title.trim() || normPath,
        input.format,
        input.scope,
        classification,
        status,
        contentHash,
        contentRedacted,
        input.sourceRef ?? null,
        input.sourcePath ?? null,
        now,
        reviewedAt,
        docId
      );
    } else {
      docId = randomUUID();
      const reviewedAt = status === "reviewed" || status === "published" ? now : null;
      db.query(
        `INSERT INTO knowledge_documents
           (id, server_uuid, server_id, path, title, format, scope, classification, status,
            content_hash, content_redacted, source_ref, source_path, created_by, created_at, updated_at, reviewed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        docId,
        input.serverUuid,
        serverId,
        normPath,
        input.title.trim() || normPath,
        input.format,
        input.scope,
        classification,
        status,
        contentHash,
        contentRedacted,
        input.sourceRef ?? null,
        input.sourcePath ?? null,
        input.createdBy,
        now,
        now,
        reviewedAt
      );
    }

    // Keep FTS5 index synchronized for this doc.
    db.query("DELETE FROM knowledge_documents_fts WHERE doc_id = ?").run(docId);
    db.query(
      `INSERT INTO knowledge_documents_fts (doc_id, server_uuid, title, path, scope, content_redacted)
       VALUES (?, ?, ?, ?, ?, ?)`
    ).run(docId, input.serverUuid, input.title.trim() || normPath, normPath, input.scope, contentRedacted);

    // Refresh extracted candidate claims when content changes (preserve verified/rejected).
    if (hashChanged && input.extractClaims !== false && input.format === "markdown") {
      db.query("DELETE FROM knowledge_claims WHERE doc_id = ? AND status = 'candidate'").run(docId);
      const claims = extractTaggedClaims(contentRedacted);
      const ins = db.query(
        `INSERT INTO knowledge_claims (doc_id, server_uuid, tag, confidence, statement, evidence_ref, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 'candidate', ?)`
      );
      for (const claim of claims) {
        ins.run(docId, input.serverUuid, claim.tag, claim.confidence, claim.statement, input.sourceRef ?? normPath, now);
      }
    }

    const row = db.query("SELECT * FROM knowledge_documents WHERE id = ?").get(docId) as KnowledgeDocRow;
    return toDoc(row);
  })();
}

export function getKnowledgeDocument(db: Db, serverUuid: string, idOrPath: string): KnowledgeDocument | null {
  const row = db
    .query("SELECT * FROM knowledge_documents WHERE server_uuid = ? AND (id = ? OR path = ?)")
    .get(serverUuid, idOrPath, idOrPath.replaceAll("\\", "/")) as KnowledgeDocRow | null;
  return row ? toDoc(row) : null;
}

export interface ListKnowledgeDocumentsFilter {
  scope?: KnowledgeScope;
  status?: KnowledgeStatus;
  includeSensitive?: boolean;
}

export function listKnowledgeDocuments(
  db: Db,
  serverUuid: string,
  filter: ListKnowledgeDocumentsFilter = {}
): KnowledgeDocument[] {
  const where = ["server_uuid = ?"];
  const params: (string | number)[] = [serverUuid];
  if (filter.scope) {
    where.push("scope = ?");
    params.push(filter.scope);
  }
  if (filter.status) {
    where.push("status = ?");
    params.push(filter.status);
  }
  if (!filter.includeSensitive) {
    where.push("classification != 'sensitive_local'");
  }
  const rows = db
    .query(`SELECT * FROM knowledge_documents WHERE ${where.join(" AND ")} ORDER BY updated_at DESC, path ASC`)
    .all(...params) as KnowledgeDocRow[];
  return rows.map(toDoc);
}

export function listKnowledgeClaims(db: Db, serverUuid: string, docId?: string): KnowledgeClaim[] {
  if (docId) {
    const rows = db
      .query("SELECT * FROM knowledge_claims WHERE server_uuid = ? AND doc_id = ? ORDER BY id ASC")
      .all(serverUuid, docId) as KnowledgeClaimRow[];
    return rows.map(toClaim);
  }
  const rows = db
    .query("SELECT * FROM knowledge_claims WHERE server_uuid = ? ORDER BY created_at DESC, id ASC")
    .all(serverUuid) as KnowledgeClaimRow[];
  return rows.map(toClaim);
}

/** Convert user/agent search input into a safe FTS5 MATCH expression. */
const FTS_RESERVED = new Set(["AND", "OR", "NOT", "NEAR"]);

export function sanitizeFtsQuery(raw: string): string {
  const tokens = raw
    .replace(/[^\p{L}\p{N}_-]+/gu, " ")
    .trim()
    .split(/\s+/)
    .filter((t) => t.length > 0 && !FTS_RESERVED.has(t.toUpperCase()))
    .slice(0, 12);
  if (tokens.length === 0) return "";
  return tokens.map((t) => `"${t.replaceAll('"', '""')}"`).join(" ");
}

export interface SearchKnowledgeOptions {
  scope?: KnowledgeScope;
  includeCandidates?: boolean;
  includeSensitive?: boolean;
  includeArchived?: boolean;
  maxResults?: number;
  maxChars?: number;
}

export function searchKnowledge(
  db: Db,
  serverUuid: string,
  query: string,
  opts: SearchKnowledgeOptions = {}
): KnowledgeSearchHit[] {
  const matchExpr = sanitizeFtsQuery(query);
  if (!matchExpr) return [];

  const maxResults = Math.min(50, Math.max(1, opts.maxResults ?? 10));
  const maxChars = Math.min(40000, Math.max(200, opts.maxChars ?? 6000));

  const where = ["fts.server_uuid = ?", "knowledge_documents_fts MATCH ?"];
  const params: (string | number)[] = [serverUuid, matchExpr];

  if (opts.scope) {
    where.push("d.scope = ?");
    params.push(opts.scope);
  }
  if (!opts.includeCandidates) {
    where.push("d.status != 'candidate'");
  }
  if (!opts.includeArchived) {
    where.push("d.status != 'archived'");
  }
  if (!opts.includeSensitive) {
    where.push("d.classification != 'sensitive_local'");
  }

  params.push(maxResults);

  const rows = db
    .query(
      `SELECT d.id AS doc_id,
              d.server_uuid,
              d.path,
              d.title,
              d.scope,
              d.classification,
              d.status,
              d.updated_at,
              snippet(knowledge_documents_fts, 5, '[', ']', '...', 24) AS snippet,
              bm25(knowledge_documents_fts) AS rank
       FROM knowledge_documents_fts fts
       JOIN knowledge_documents d ON d.id = fts.doc_id
       WHERE ${where.join(" AND ")}
       ORDER BY rank ASC, d.updated_at DESC
       LIMIT ?`
    )
    .all(...params) as {
    doc_id: string;
    server_uuid: string;
    path: string;
    title: string;
    scope: KnowledgeScope;
    classification: KnowledgeClassification;
    status: KnowledgeStatus;
    updated_at: string;
    snippet: string;
    rank: number;
  }[];

  const hits: KnowledgeSearchHit[] = [];
  let usedChars = 0;
  for (const row of rows) {
    const remaining = maxChars - usedChars;
    if (remaining <= 0) break;
    const snippet = row.snippet.length > remaining ? row.snippet.slice(0, remaining) : row.snippet;
    usedChars += snippet.length;
    hits.push({
      docId: row.doc_id,
      serverUuid: row.server_uuid,
      path: row.path,
      title: row.title,
      scope: row.scope,
      classification: row.classification,
      status: row.status,
      snippet,
      score: row.rank,
      updatedAt: row.updated_at,
    });
  }
  return hits;
}

export interface UpsertEntityInput {
  serverUuid: string;
  entityType: string;
  name: string;
  summary?: string;
}

export function upsertKnowledgeEntity(db: Db, input: UpsertEntityInput): string {
  const now = new Date().toISOString();
  const existing = db
    .query("SELECT id FROM knowledge_entities WHERE server_uuid = ? AND entity_type = ? AND name = ?")
    .get(input.serverUuid, input.entityType, input.name) as { id: string } | null;
  if (existing) {
    db.query("UPDATE knowledge_entities SET summary = ?, updated_at = ? WHERE id = ?").run(
      redact(input.summary ?? ""),
      now,
      existing.id
    );
    return existing.id;
  }
  const id = randomUUID();
  db.query(
    `INSERT INTO knowledge_entities (id, server_uuid, entity_type, name, summary, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).run(id, input.serverUuid, input.entityType, input.name, redact(input.summary ?? ""), now);
  return id;
}

export interface AddRelationInput {
  serverUuid: string;
  fromEntityId: string;
  toEntityId: string;
  relation: string;
  evidenceDocId?: string | null;
}

export function addKnowledgeRelation(db: Db, input: AddRelationInput): void {
  const now = new Date().toISOString();
  db.query(
    `INSERT OR IGNORE INTO knowledge_relations
       (server_uuid, from_entity_id, to_entity_id, relation, evidence_doc_id, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).run(input.serverUuid, input.fromEntityId, input.toEntityId, input.relation, input.evidenceDocId ?? null, now);
}
