import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initDb } from "../src/db";
import { deleteServer, upsertServer } from "../src/db/queries";
import { ensureKnowledgeLayout, readKnowledgeSalt, safeKnowledgePath } from "../src/knowledge/layout";

describe("knowledge bank schema v5", () => {
  test("migrates v4 database to v5 with knowledge tables and FTS5", () => {
    const dir = mkdtempSync(join(tmpdir(), "coalesce-kschema-"));
    const dbPath = join(dir, "test.db");
    try {
      const raw = new Database(dbPath, { create: true });
      raw.exec(`
        CREATE TABLE servers (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          name TEXT NOT NULL,
          panel_url TEXT NOT NULL,
          node_id INTEGER,
          uuid TEXT NOT NULL UNIQUE,
          credentials_ref TEXT NOT NULL,
          server_id TEXT,
          panel_id INTEGER,
          panel_identifier TEXT,
          panel_uuid TEXT,
          environment TEXT NOT NULL DEFAULT 'production'
        );
        CREATE TABLE server_memories (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          server_uuid TEXT NOT NULL REFERENCES servers(uuid),
          kind TEXT NOT NULL CHECK (kind IN ('bugfix','anomaly','context','session')),
          content TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
        CREATE TABLE execution_logs (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          server_uuid TEXT NOT NULL REFERENCES servers(uuid),
          task TEXT NOT NULL,
          summary TEXT NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('success','failed','rolled_back','investigated','interrupted')),
          created_at TEXT NOT NULL
        );
        CREATE TABLE chat_sessions (
          id TEXT PRIMARY KEY,
          server_uuid TEXT NOT NULL REFERENCES servers(uuid),
          title TEXT NOT NULL DEFAULT 'New session',
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          compacted_at TEXT,
          context_tokens INTEGER NOT NULL DEFAULT 0,
          pinned INTEGER NOT NULL DEFAULT 0,
          agent_cli TEXT,
          agent_ref TEXT,
          agent_model TEXT
        );
        CREATE TABLE chat_messages (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          session_id TEXT NOT NULL REFERENCES chat_sessions(id),
          role TEXT NOT NULL CHECK (role IN ('system','user','assistant','tool')),
          content TEXT NOT NULL,
          agent_visible INTEGER NOT NULL DEFAULT 1,
          created_at TEXT NOT NULL,
          run_id TEXT
        );
        CREATE TABLE server_workspaces (
          server_uuid TEXT PRIMARY KEY REFERENCES servers(uuid),
          path TEXT NOT NULL,
          setup_done INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL
        );
        CREATE TABLE ptero_access_points (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          name TEXT NOT NULL,
          panel_url TEXT NOT NULL,
          client_key_ref TEXT NOT NULL,
          app_key_ref TEXT,
          created_at TEXT NOT NULL
        );
        CREATE TABLE app_settings (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );
        CREATE TABLE chat_runs (
          id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL REFERENCES chat_sessions(id),
          server_uuid TEXT NOT NULL,
          state TEXT NOT NULL CHECK (state IN ('running','succeeded','failed','interrupted')),
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          settings TEXT
        );
        CREATE TABLE tool_approvals (
          id TEXT PRIMARY KEY,
          server_uuid TEXT NOT NULL REFERENCES servers(uuid),
          run_id TEXT NOT NULL,
          tool TEXT NOT NULL,
          canonical_args TEXT NOT NULL,
          consumed_at TEXT,
          created_at TEXT NOT NULL
        );
        CREATE TABLE operation_approvals (
          id TEXT PRIMARY KEY,
          server_uuid TEXT NOT NULL REFERENCES servers(uuid),
          server_id TEXT NOT NULL,
          session_id TEXT,
          run_id TEXT NOT NULL,
          tool_call_id TEXT,
          capability_id TEXT NOT NULL,
          tool_name TEXT NOT NULL,
          args_digest TEXT NOT NULL,
          args_redacted TEXT NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('pending','approved','denied','expired','cancelled','consumed')),
          created_at TEXT NOT NULL,
          expires_at TEXT NOT NULL,
          resolved_at TEXT,
          consumed_at TEXT
        );
        CREATE TABLE audit_events (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          server_uuid TEXT NOT NULL REFERENCES servers(uuid),
          server_id TEXT NOT NULL,
          session_id TEXT,
          run_id TEXT,
          tool_call_id TEXT,
          capability_id TEXT,
          tool_name TEXT,
          event_type TEXT NOT NULL,
          outcome TEXT NOT NULL,
          detail TEXT,
          created_at TEXT NOT NULL
        );
        CREATE TABLE sftp_configs (
          server_uuid TEXT PRIMARY KEY REFERENCES servers(uuid),
          host TEXT NOT NULL,
          port INTEGER NOT NULL DEFAULT 2022,
          username TEXT NOT NULL,
          credentials_ref TEXT NOT NULL,
          read_only INTEGER NOT NULL DEFAULT 1,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE sftp_known_hosts (
          host TEXT NOT NULL,
          port INTEGER NOT NULL,
          algorithm TEXT NOT NULL,
          fingerprint TEXT NOT NULL,
          pinned_at TEXT NOT NULL,
          PRIMARY KEY (host, port)
        );
        PRAGMA user_version = 4;
      `);
      raw.close();

      const db = initDb(dbPath);
      expect((db.query("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(7);

      const tables = new Set(
        (db.query("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((r) => r.name)
      );
      expect(tables.has("knowledge_documents")).toBe(true);
      expect(tables.has("knowledge_documents_fts")).toBe(true);
      expect(tables.has("knowledge_claims")).toBe(true);
      expect(tables.has("knowledge_entities")).toBe(true);
      expect(tables.has("knowledge_relations")).toBe(true);
      db.close();

      // Secondary attachment validates v5 schema cleanly without mutating
      const attached = initDb(dbPath, { recover: false });
      expect(attached).toBeTruthy();
      attached.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("deleteServer cascades all knowledge rows including FTS", () => {
    const db = initDb(":memory:");
    upsertServer(db, {
      name: "Alpha",
      panelUrl: "https://panel.example.com",
      uuid: "srv-alpha",
      credentialsRef: "cred-alpha",
    });
    const now = new Date().toISOString();
    db.query(
      `INSERT INTO knowledge_documents
         (id, server_uuid, server_id, path, title, format, scope, classification, status, content_hash, content_redacted, created_by, created_at, updated_at)
       VALUES ('doc-1', 'srv-alpha', 'srv-alpha', 'docs/overview.md', 'Overview', 'markdown', 'overview', 'public_server', 'published', 'h1', 'Paper 1.21.4 server', 'test', ?, ?)`
    ).run(now, now);
    db.query(
      `INSERT INTO knowledge_documents_fts (doc_id, server_uuid, title, path, scope, content_redacted)
       VALUES ('doc-1', 'srv-alpha', 'Overview', 'docs/overview.md', 'overview', 'Paper 1.21.4 server')`
    ).run();
    db.query(
      `INSERT INTO knowledge_claims (doc_id, server_uuid, tag, confidence, statement, status, created_at)
       VALUES ('doc-1', 'srv-alpha', 'observed', 0.9, 'Runs Paper 1.21.4', 'verified', ?)`
    ).run(now);
    db.query(
      `INSERT INTO knowledge_entities (id, server_uuid, entity_type, name, summary, updated_at)
       VALUES ('ent-1', 'srv-alpha', 'plugin', 'LuckPerms', 'Permissions', ?)`
    ).run(now);
    db.query(
      `INSERT INTO knowledge_entities (id, server_uuid, entity_type, name, summary, updated_at)
       VALUES ('ent-2', 'srv-alpha', 'plugin', 'Vault', 'Economy API', ?)`
    ).run(now);
    db.query(
      `INSERT INTO knowledge_relations (server_uuid, from_entity_id, to_entity_id, relation, evidence_doc_id, created_at)
       VALUES ('srv-alpha', 'ent-1', 'ent-2', 'integrates_with', 'doc-1', ?)`
    ).run(now);

    expect(deleteServer(db, "srv-alpha")).toBe(true);

    for (const tbl of [
      "knowledge_documents",
      "knowledge_documents_fts",
      "knowledge_claims",
      "knowledge_entities",
      "knowledge_relations",
    ]) {
      const count = (db.query(`SELECT COUNT(*) AS c FROM ${tbl}`).get() as { c: number }).c;
      expect(count).toBe(0);
    }
    db.close();
  });

  test("ensureKnowledgeLayout is idempotent and safeKnowledgePath rejects escapes", () => {
    const dir = mkdtempSync(join(tmpdir(), "coalesce-klayout-"));
    try {
      const layout = ensureKnowledgeLayout(dir);
      expect(existsSync(layout.docsDir)).toBe(true);
      expect(existsSync(layout.datasetsDir)).toBe(true);
      expect(existsSync(layout.candidatesDir)).toBe(true);
      expect(existsSync(layout.indexPath)).toBe(true);
      expect(existsSync(layout.opsLogPath)).toBe(true);
      expect(existsSync(layout.saltPath)).toBe(true);

      const firstSalt = readKnowledgeSalt(layout);
      expect(firstSalt.length).toBe(64);
      const firstIndex = readFileSync(layout.indexPath, "utf8");

      const again = ensureKnowledgeLayout(dir);
      expect(readKnowledgeSalt(again)).toBe(firstSalt);
      expect(readFileSync(again.indexPath, "utf8")).toBe(firstIndex);

      expect(safeKnowledgePath(layout, "docs/overview.md")).toBe(join(layout.root, "docs", "overview.md"));
      expect(() => safeKnowledgePath(layout, "../outside.md")).toThrow();
      expect(() => safeKnowledgePath(layout, "docs/../../escape.md")).toThrow();
      expect(() => safeKnowledgePath(layout, "/etc/passwd")).toThrow();
      expect(() => safeKnowledgePath(layout, "C:\\Windows\\System32\\cmd.exe")).toThrow();
      expect(() => safeKnowledgePath(layout, "docs/bad\0.md")).toThrow();
      expect(() => safeKnowledgePath(layout, "")).toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
