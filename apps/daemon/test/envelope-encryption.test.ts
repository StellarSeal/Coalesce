import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertPublicCredentialTarget } from "../src/security/credentials";
import {
  DataDecryptionError,
  DataEncryptionNotInitializedError,
  decryptBytes,
  decryptField,
  encryptBytes,
  encryptField,
  initDataEncryptionForTests,
  isEncryptedBytes,
  isEncryptedEnvelope,
  resetDataEncryptionForTests,
} from "../src/security/envelope";
import { initDb } from "../src/db";
import {
  addExecutionLog,
  addMemory,
  addMessage,
  createRun,
  createSession,
  finishRun,
  listMessages,
  promptMemories,
  reconcileInterruptedToolCalls,
  upsertServer,
  upsertSftpConfig,
} from "../src/db/queries";
import {
  consumeOperationApproval,
  createOperationApproval,
  listAuditEvents,
  resolveOperationApproval,
} from "../src/capabilities/audit";

const cleanups: Array<() => void> = [];

afterEach(() => {
  resetDataEncryptionForTests();
  while (cleanups.length) cleanups.pop()?.();
});

describe("envelope encryption at rest (Phase 1)", () => {
  test("reserves coalesce/data-key and knowledge salt prefixes against public credential API", () => {
    for (const blocked of [
      "coalesce/data-key",
      "coalesce_data-key",
      "COALESCE_DATA-KEY",
      "coalesce/knowledge-salt/srv-1",
      "coalesce_knowledge-salt_srv-1",
    ]) {
      expect(() => assertPublicCredentialTarget(blocked)).toThrow();
    }
    expect(() => assertPublicCredentialTarget("coalesce/sftp-srv-1")).not.toThrow();
  });

  test("encrypts/decrypts text and binary payloads with AAD binding and fails closed on tampering", () => {
    initDataEncryptionForTests(randomBytes(32));

    const env = encryptField("db-pass=super-secret-value", "chat_messages.content");
    expect(isEncryptedEnvelope(env)).toBe(true);
    expect(env).not.toContain("super-secret-value");
    expect(decryptField(env, "chat_messages.content")).toBe("db-pass=super-secret-value");
    expect(() => decryptField(env, "server_memories.content")).toThrow(DataDecryptionError);

    const tampered = env.slice(0, -2) + (env.endsWith("AA") ? "BB" : "AA");
    expect(() => decryptField(tampered, "chat_messages.content")).toThrow(DataDecryptionError);

    // Wrong key fails closed
    initDataEncryptionForTests(randomBytes(32));
    expect(() => decryptField(env, "chat_messages.content")).toThrow(DataDecryptionError);

    // Binary envelope round-trip + tamper rejection
    initDataEncryptionForTests(randomBytes(32));
    const bin = encryptBytes(Buffer.from("binary-config-payload", "utf8"), "workspace.file");
    expect(isEncryptedBytes(bin)).toBe(true);
    expect(bin.toString("utf8")).not.toContain("binary-config-payload");
    expect(decryptBytes(bin, "workspace.file").toString("utf8")).toBe("binary-config-payload");
    expect(() => decryptBytes(bin, "workspace.other")).toThrow(DataDecryptionError);
  });

  test("fails closed when uninitialized and auto-key is disabled", () => {
    resetDataEncryptionForTests({ disableAutoKey: true });
    expect(() => encryptField("secret", "chat_messages.content")).toThrow(DataEncryptionNotInitializedError);
    resetDataEncryptionForTests();
  });

  test("SQLite fields encrypt on disk, upsertServer updates cleanly, audit avoids double-encryption, and reconcileInterruptedToolCalls decrypts", () => {
    initDataEncryptionForTests(randomBytes(32));
    const db = initDb(":memory:");
    cleanups.push(() => db.close());

    upsertServer(db, {
      name: "Survival",
      panelUrl: "https://panel.internal.test",
      uuid: "srv-1",
      credentialsRef: "ptero/srv-1",
    });
    // N-02: Updating existing server must decrypt existing.panel_url before normalization check
    const updated = upsertServer(db, {
      name: "Survival Updated",
      panelUrl: "https://panel.internal.test/",
      uuid: "srv-1",
      credentialsRef: "ptero/srv-1",
    });
    expect(updated.panelUrl).toBe("https://panel.internal.test/");
    expect(() =>
      upsertServer(db, {
        name: "Wrong Panel",
        panelUrl: "https://other.internal.test",
        uuid: "srv-1",
        credentialsRef: "ptero/srv-1",
      })
    ).toThrow(/already belongs to panel 'https:\/\/panel\.internal\.test\/'/);

    const rawSrv = db.query("SELECT panel_url FROM servers WHERE uuid = 'srv-1'").get() as { panel_url: string };
    expect(isEncryptedEnvelope(rawSrv.panel_url)).toBe(true);

    upsertSftpConfig(db, {
      serverUuid: "srv-1",
      host: "node-01.internal.net",
      port: 2022,
      username: "mc.a1b2c3d4",
      credentialsRef: "sftp/srv-1",
    });
    const rawSftp = db.query("SELECT host, username FROM sftp_configs WHERE server_uuid = 'srv-1'").get() as {
      host: string;
      username: string;
    };
    expect(isEncryptedEnvelope(rawSftp.host)).toBe(true);
    expect(isEncryptedEnvelope(rawSftp.username)).toBe(true);

    const session = createSession(db, "srv-1", "Debug redis://:pass@10.0.0.5:6379");
    const runId = createRun(db, session.id, "srv-1");
    addMessage(
      db,
      session.id,
      "assistant",
      JSON.stringify({
        text: null,
        tool_calls: [{ id: "tc-done", type: "function", function: { name: "write_file", arguments: "{}" } }, { id: "tc-miss", type: "function", function: { name: "power", arguments: "{}" } }],
      }),
      true,
      runId
    );
    addMessage(db, session.id, "tool", JSON.stringify({ tool_call_id: "tc-done", content: "ok", ok: true }), true, runId);
    finishRun(db, runId, "interrupted");

    // Reconcile on encrypted tool rows inserts only missing tc-miss
    expect(reconcileInterruptedToolCalls(db, session.id)).toBe(1);
    expect(reconcileInterruptedToolCalls(db, session.id)).toBe(0);
    const msgs = listMessages(db, session.id);
    expect(msgs.filter((m) => m.role === "tool")).toHaveLength(2);
    const rawMsg = db.query("SELECT content FROM chat_messages WHERE session_id = ? LIMIT 1").get(session.id) as {
      content: string;
    };
    expect(isEncryptedEnvelope(rawMsg.content)).toBe(true);

    // N-01: resolveOperationApproval & consumeOperationApproval must not double-encrypt audit detail
    const pending = createOperationApproval(db, {
      serverUuid: "srv-1",
      runId,
      toolName: "write_file",
      args: { path: "config.yml", content: "secret-val" },
      status: "pending",
    });
    expect(resolveOperationApproval(db, pending.id, "approved", { consumeImmediately: true })).toBe(true);
    const preApproved = createOperationApproval(db, {
      serverUuid: "srv-1",
      runId,
      toolName: "write_file",
      args: { path: "config2.yml", content: "secret-val-2" },
      status: "approved",
    });
    expect(
      consumeOperationApproval(db, {
        serverUuid: "srv-1",
        runId,
        toolName: "write_file",
        args: { path: "config2.yml", content: "secret-val-2" },
      })
    ).toBe(true);
    void preApproved;

    const events = listAuditEvents(db, { runId });
    expect(events.length).toBeGreaterThanOrEqual(4);
    for (const ev of events) {
      expect(ev.detail).not.toBeNull();
      expect(isEncryptedEnvelope(ev.detail!)).toBe(false);
    }

    // addMemory & addExecutionLog encrypt raw SQL rows
    addMemory(db, "srv-1", "bugfix", "fixed sk-abcdefghijklmnop123456 leak");
    addExecutionLog(db, "srv-1", "check ptlc_1234567890abcdefghij", "done", "success");
    const mem = promptMemories(db, "srv-1");
    expect(mem[0].content).toContain("[redacted]");
    const rawMem = db.query("SELECT content FROM server_memories LIMIT 1").get() as { content: string };
    expect(isEncryptedEnvelope(rawMem.content)).toBe(true);
  });

  test("migrates legacy plaintext v7 SQLite rows once atomically and leaves no plaintext on disk", () => {
    const dir = mkdtempSync(join(tmpdir(), "coalesce-enc-mig-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const dbPath = join(dir, "legacy.db");

    const seed = new Database(dbPath, { create: true });
    seed.exec(`
      CREATE TABLE servers (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, panel_url TEXT NOT NULL, node_id INTEGER, uuid TEXT NOT NULL UNIQUE, credentials_ref TEXT NOT NULL, server_id TEXT, panel_id INTEGER, panel_identifier TEXT, panel_uuid TEXT, environment TEXT NOT NULL DEFAULT 'production');
      CREATE TABLE server_memories (id INTEGER PRIMARY KEY AUTOINCREMENT, server_uuid TEXT NOT NULL REFERENCES servers(uuid), kind TEXT NOT NULL, content TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE TABLE execution_logs (id INTEGER PRIMARY KEY AUTOINCREMENT, server_uuid TEXT NOT NULL REFERENCES servers(uuid), task TEXT NOT NULL, summary TEXT NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE TABLE chat_sessions (id TEXT PRIMARY KEY, server_uuid TEXT NOT NULL REFERENCES servers(uuid), title TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, compacted_at TEXT, context_tokens INTEGER NOT NULL DEFAULT 0, pinned INTEGER NOT NULL DEFAULT 0, agent_cli TEXT, agent_ref TEXT, agent_model TEXT);
      CREATE TABLE chat_messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL REFERENCES chat_sessions(id), role TEXT NOT NULL, content TEXT NOT NULL, agent_visible INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, run_id TEXT);
      CREATE TABLE server_workspaces (server_uuid TEXT PRIMARY KEY REFERENCES servers(uuid), path TEXT NOT NULL, setup_done INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL);
      CREATE TABLE ptero_access_points (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, panel_url TEXT NOT NULL, client_key_ref TEXT NOT NULL, app_key_ref TEXT, created_at TEXT NOT NULL);
      CREATE TABLE app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE chat_runs (id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES chat_sessions(id), server_uuid TEXT NOT NULL REFERENCES servers(uuid), state TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, settings TEXT);
      CREATE TABLE tool_approvals (id TEXT PRIMARY KEY, server_uuid TEXT NOT NULL REFERENCES servers(uuid), run_id TEXT NOT NULL, tool TEXT NOT NULL, canonical_args TEXT NOT NULL, created_at TEXT NOT NULL, consumed_at TEXT);
      CREATE TABLE operation_approvals (id TEXT PRIMARY KEY, server_uuid TEXT NOT NULL REFERENCES servers(uuid), server_id TEXT NOT NULL, session_id TEXT, run_id TEXT NOT NULL, tool_call_id TEXT, capability_id TEXT NOT NULL, tool_name TEXT NOT NULL, args_digest TEXT NOT NULL, args_redacted TEXT NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL, expires_at TEXT NOT NULL, resolved_at TEXT, consumed_at TEXT);
      CREATE TABLE audit_events (id INTEGER PRIMARY KEY AUTOINCREMENT, server_uuid TEXT NOT NULL REFERENCES servers(uuid), server_id TEXT NOT NULL, session_id TEXT, run_id TEXT, tool_call_id TEXT, capability_id TEXT, tool_name TEXT, event_type TEXT NOT NULL, outcome TEXT NOT NULL, detail TEXT, created_at TEXT NOT NULL);
      CREATE TABLE sftp_configs (server_uuid TEXT PRIMARY KEY REFERENCES servers(uuid), host TEXT NOT NULL, port INTEGER NOT NULL DEFAULT 2022, username TEXT NOT NULL, credentials_ref TEXT NOT NULL, read_only INTEGER NOT NULL DEFAULT 1, updated_at TEXT NOT NULL);
      CREATE TABLE sftp_known_hosts (host TEXT NOT NULL, port INTEGER NOT NULL, algorithm TEXT NOT NULL, fingerprint TEXT NOT NULL, pinned_at TEXT NOT NULL, PRIMARY KEY (host, port));
      CREATE TABLE knowledge_documents (id TEXT PRIMARY KEY, server_uuid TEXT NOT NULL, server_id TEXT NOT NULL, path TEXT NOT NULL, title TEXT NOT NULL, format TEXT NOT NULL, scope TEXT NOT NULL, classification TEXT NOT NULL, status TEXT NOT NULL, content_hash TEXT NOT NULL, content_redacted TEXT NOT NULL, source_ref TEXT, source_path TEXT, created_by TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, reviewed_at TEXT);
      CREATE VIRTUAL TABLE knowledge_documents_fts USING fts5(doc_id UNINDEXED, server_uuid UNINDEXED, title, path, scope, content_redacted);
      CREATE TABLE knowledge_claims (id INTEGER PRIMARY KEY AUTOINCREMENT, doc_id TEXT NOT NULL, server_uuid TEXT NOT NULL, tag TEXT NOT NULL, confidence REAL NOT NULL, statement TEXT NOT NULL, evidence_ref TEXT, status TEXT NOT NULL, created_at TEXT NOT NULL, reviewed_at TEXT);
      CREATE TABLE knowledge_entities (id TEXT PRIMARY KEY, server_uuid TEXT NOT NULL, entity_type TEXT NOT NULL, name TEXT NOT NULL, summary TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE knowledge_relations (id INTEGER PRIMARY KEY AUTOINCREMENT, server_uuid TEXT NOT NULL, from_entity_id TEXT NOT NULL, to_entity_id TEXT NOT NULL, relation TEXT NOT NULL, evidence_doc_id TEXT, created_at TEXT NOT NULL);
      CREATE TABLE orchestrator_jobs (id TEXT PRIMARY KEY, server_uuid TEXT NOT NULL, server_id TEXT NOT NULL, title TEXT NOT NULL, status TEXT NOT NULL, mutating INTEGER NOT NULL, created_by TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, started_at TEXT, finished_at TEXT);
      CREATE TABLE orchestrator_steps (id TEXT PRIMARY KEY, job_id TEXT NOT NULL, server_uuid TEXT NOT NULL, step_index INTEGER NOT NULL, name TEXT NOT NULL, harness_id TEXT, prompt TEXT NOT NULL, status TEXT NOT NULL, attempts INTEGER NOT NULL, max_retries INTEGER NOT NULL, output_redacted TEXT, error_redacted TEXT, started_at TEXT, finished_at TEXT);
      CREATE TABLE scheduled_tasks (id TEXT PRIMARY KEY, server_uuid TEXT NOT NULL, name TEXT NOT NULL, interval_seconds INTEGER NOT NULL, mode TEXT NOT NULL, enabled INTEGER NOT NULL, mutating INTEGER NOT NULL, harness_id TEXT, prompt TEXT NOT NULL, lease_owner TEXT, lease_until TEXT, next_run_at TEXT NOT NULL, last_run_at TEXT, last_status TEXT, last_error TEXT, retry_count INTEGER NOT NULL, max_retries INTEGER NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      PRAGMA user_version = 7;
      INSERT INTO servers (name, panel_url, uuid, credentials_ref, server_id, panel_identifier) VALUES ('Legacy', 'https://legacy-panel.local', 'u1', 'cred-1', 'u1', 'u1');
      INSERT INTO server_memories (server_uuid, kind, content, created_at) VALUES ('u1', 'bugfix', 'legacy-secret-note', '2026-01-01T00:00:00Z');
      INSERT INTO chat_sessions (id, server_uuid, title, created_at, updated_at) VALUES ('s1', 'u1', 'Legacy title', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
      INSERT INTO chat_messages (session_id, role, content, agent_visible, created_at) VALUES ('s1', 'user', 'legacy message text', 1, '2026-01-01T00:00:00Z');
    `);
    seed.close();

    initDataEncryptionForTests(randomBytes(32));
    const db = initDb(dbPath);
    cleanups.push(() => db.close());

    const rawPanel = (db.query("SELECT panel_url FROM servers WHERE uuid = 'u1'").get() as { panel_url: string }).panel_url;
    const rawMem = (db.query("SELECT content FROM server_memories").get() as { content: string }).content;
    const rawMsg = (db.query("SELECT content FROM chat_messages").get() as { content: string }).content;
    expect(isEncryptedEnvelope(rawPanel)).toBe(true);
    expect(isEncryptedEnvelope(rawMem)).toBe(true);
    expect(isEncryptedEnvelope(rawMsg)).toBe(true);
    expect(decryptField(rawPanel, "servers.panel_url")).toBe("https://legacy-panel.local");
    expect(promptMemories(db, "u1")[0].content).toBe("legacy-secret-note");
    expect(listMessages(db, "s1")[0].content).toBe("legacy message text");
  });
});
