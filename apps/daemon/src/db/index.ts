import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { encryptField, isEncryptedEnvelope } from "../security/envelope";
import { reconcileInterruptedToolCalls } from "./queries";

export type Db = Database;

/** Open (or create) the SQLite store and ensure schema. Idempotent (owner path). */
export interface InitDbOptions {
  /**
   * false = secondary attachment (MCP): validate the daemon-owned schema and
   * attach WITHOUT initializing, migrating, cleaning, or recovering.
   */
  recover?: boolean;
}

export function initDb(path: string, options: InitDbOptions = {}): Db {
  const recover = options.recover !== false;
  // Bun's create:false throws SQLITE_MISUSE even on existing files (verified in
  // db/attachment.test.ts), so guard with an existence check instead: attach
  // must fail on a missing store without materializing one.
  if (!recover && !existsSync(path)) {
    throw new Error(`coalesce db at '${path}' does not exist - start the daemon first`);
  }
  const db = new Database(path, { create: true });
  // Wait briefly on lock contention (daemon + MCP handles share the file)
  // instead of failing fast; WAL allows one writer + many readers.
  db.exec("PRAGMA busy_timeout = 5000;");
  if (!recover) return attachValidated(db, path);
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec(`
    CREATE TABLE IF NOT EXISTS servers (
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
    CREATE TABLE IF NOT EXISTS server_memories (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      server_uuid TEXT NOT NULL REFERENCES servers(uuid),
      kind TEXT NOT NULL CHECK (kind IN ('bugfix','anomaly','context','session')),
      content TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS execution_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      server_uuid TEXT NOT NULL REFERENCES servers(uuid),
      task TEXT NOT NULL,
      summary TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('success','failed','rolled_back','investigated','interrupted')),
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_memories_server ON server_memories(server_uuid);
    CREATE INDEX IF NOT EXISTS idx_execlogs_server ON execution_logs(server_uuid);
  `);
  db.exec(`
    CREATE TABLE IF NOT EXISTS chat_sessions (
      id TEXT PRIMARY KEY,
      server_uuid TEXT NOT NULL REFERENCES servers(uuid),
      title TEXT NOT NULL DEFAULT 'New session',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      compacted_at TEXT,
      context_tokens INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS chat_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL REFERENCES chat_sessions(id),
      role TEXT NOT NULL CHECK (role IN ('system','user','assistant','tool')),
      content TEXT NOT NULL,
      agent_visible INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS server_workspaces (
      server_uuid TEXT PRIMARY KEY REFERENCES servers(uuid),
      path TEXT NOT NULL,
      setup_done INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_sessions_server ON chat_sessions(server_uuid);
    CREATE INDEX IF NOT EXISTS idx_messages_session ON chat_messages(session_id);
  `);
  db.exec(`
    CREATE TABLE IF NOT EXISTS ptero_access_points (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      panel_url TEXT NOT NULL,
      client_key_ref TEXT NOT NULL,
      app_key_ref TEXT,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS app_settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `);
  db.exec(`
    CREATE TABLE IF NOT EXISTS chat_runs (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES chat_sessions(id),
      server_uuid TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('running','succeeded','failed','interrupted')),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_runs_session ON chat_runs(session_id);
    CREATE TABLE IF NOT EXISTS tool_approvals (
      id TEXT PRIMARY KEY,
      server_uuid TEXT NOT NULL REFERENCES servers(uuid),
      run_id TEXT NOT NULL,
      tool TEXT NOT NULL,
      canonical_args TEXT NOT NULL,
      consumed_at TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_approvals_lookup ON tool_approvals(server_uuid, run_id, tool, consumed_at);
    CREATE TABLE IF NOT EXISTS operation_approvals (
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
    CREATE INDEX IF NOT EXISTS idx_op_approvals_lookup ON operation_approvals(server_uuid, run_id, capability_id, args_digest, status);
    CREATE INDEX IF NOT EXISTS idx_op_approvals_server ON operation_approvals(server_id, created_at);
    CREATE TABLE IF NOT EXISTS audit_events (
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
    CREATE INDEX IF NOT EXISTS idx_audit_server ON audit_events(server_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_audit_run ON audit_events(run_id, created_at);
    CREATE TABLE IF NOT EXISTS sftp_configs (
      server_uuid TEXT PRIMARY KEY REFERENCES servers(uuid),
      host TEXT NOT NULL,
      port INTEGER NOT NULL DEFAULT 2022,
      username TEXT NOT NULL,
      credentials_ref TEXT NOT NULL,
      read_only INTEGER NOT NULL DEFAULT 1,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sftp_known_hosts (
      host TEXT NOT NULL,
      port INTEGER NOT NULL,
      algorithm TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      pinned_at TEXT NOT NULL,
      PRIMARY KEY (host, port)
    );
    CREATE TABLE IF NOT EXISTS knowledge_documents (
      id TEXT PRIMARY KEY,
      server_uuid TEXT NOT NULL REFERENCES servers(uuid),
      server_id TEXT NOT NULL,
      path TEXT NOT NULL,
      title TEXT NOT NULL,
      format TEXT NOT NULL CHECK (format IN ('markdown','json','csv')),
      scope TEXT NOT NULL,
      classification TEXT NOT NULL CHECK (classification IN ('public_server','operator_internal','sensitive_local')),
      status TEXT NOT NULL CHECK (status IN ('candidate','reviewed','published','archived')),
      content_hash TEXT NOT NULL,
      content_redacted TEXT NOT NULL,
      source_ref TEXT,
      source_path TEXT,
      created_by TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      reviewed_at TEXT,
      UNIQUE (server_uuid, path)
    );
    CREATE INDEX IF NOT EXISTS idx_kdocs_server ON knowledge_documents(server_uuid, status, scope);
    CREATE VIRTUAL TABLE IF NOT EXISTS knowledge_documents_fts USING fts5(
      doc_id UNINDEXED,
      server_uuid UNINDEXED,
      title,
      path,
      scope,
      content_redacted
    );
    CREATE TABLE IF NOT EXISTS knowledge_claims (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      doc_id TEXT NOT NULL REFERENCES knowledge_documents(id),
      server_uuid TEXT NOT NULL REFERENCES servers(uuid),
      tag TEXT NOT NULL CHECK (tag IN ('observed','owner','inferred')),
      confidence REAL NOT NULL DEFAULT 0.7,
      statement TEXT NOT NULL,
      evidence_ref TEXT,
      status TEXT NOT NULL CHECK (status IN ('candidate','verified','rejected')),
      created_at TEXT NOT NULL,
      reviewed_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_kclaims_doc ON knowledge_claims(doc_id);
    CREATE INDEX IF NOT EXISTS idx_kclaims_server ON knowledge_claims(server_uuid, status);
    CREATE TABLE IF NOT EXISTS knowledge_entities (
      id TEXT PRIMARY KEY,
      server_uuid TEXT NOT NULL REFERENCES servers(uuid),
      entity_type TEXT NOT NULL,
      name TEXT NOT NULL,
      summary TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL,
      UNIQUE (server_uuid, entity_type, name)
    );
    CREATE INDEX IF NOT EXISTS idx_kentities_server ON knowledge_entities(server_uuid, entity_type);
    CREATE TABLE IF NOT EXISTS knowledge_relations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      server_uuid TEXT NOT NULL REFERENCES servers(uuid),
      from_entity_id TEXT NOT NULL REFERENCES knowledge_entities(id),
      to_entity_id TEXT NOT NULL REFERENCES knowledge_entities(id),
      relation TEXT NOT NULL,
      evidence_doc_id TEXT REFERENCES knowledge_documents(id),
      created_at TEXT NOT NULL,
      UNIQUE (server_uuid, from_entity_id, to_entity_id, relation)
    );
    CREATE INDEX IF NOT EXISTS idx_krels_server ON knowledge_relations(server_uuid);
    CREATE TABLE IF NOT EXISTS orchestrator_jobs (
      id TEXT PRIMARY KEY,
      server_uuid TEXT NOT NULL REFERENCES servers(uuid),
      server_id TEXT NOT NULL,
      title TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('pending','running','succeeded','failed','cancelled','interrupted')),
      mutating INTEGER NOT NULL DEFAULT 0,
      created_by TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      started_at TEXT,
      finished_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_ojobs_server ON orchestrator_jobs(server_uuid, status, created_at);
    CREATE TABLE IF NOT EXISTS orchestrator_steps (
      id TEXT PRIMARY KEY,
      job_id TEXT NOT NULL REFERENCES orchestrator_jobs(id),
      server_uuid TEXT NOT NULL REFERENCES servers(uuid),
      step_index INTEGER NOT NULL,
      name TEXT NOT NULL,
      harness_id TEXT,
      prompt TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('pending','running','succeeded','failed','cancelled','skipped')),
      attempts INTEGER NOT NULL DEFAULT 0,
      max_retries INTEGER NOT NULL DEFAULT 0,
      output_redacted TEXT,
      error_redacted TEXT,
      started_at TEXT,
      finished_at TEXT,
      UNIQUE (job_id, step_index)
    );
    CREATE INDEX IF NOT EXISTS idx_osteps_job ON orchestrator_steps(job_id, step_index);
    CREATE TABLE IF NOT EXISTS scheduled_tasks (
      id TEXT PRIMARY KEY,
      server_uuid TEXT NOT NULL REFERENCES servers(uuid),
      name TEXT NOT NULL,
      interval_seconds INTEGER NOT NULL,
      mode TEXT NOT NULL CHECK (mode IN ('desktop_only','always')) DEFAULT 'desktop_only',
      enabled INTEGER NOT NULL DEFAULT 1,
      mutating INTEGER NOT NULL DEFAULT 0,
      harness_id TEXT,
      prompt TEXT NOT NULL,
      lease_owner TEXT,
      lease_until TEXT,
      next_run_at TEXT NOT NULL,
      last_run_at TEXT,
      last_status TEXT,
      last_error TEXT,
      retry_count INTEGER NOT NULL DEFAULT 0,
      max_retries INTEGER NOT NULL DEFAULT 2,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_sched_due ON scheduled_tasks(enabled, next_run_at);
  `);
  // Additive column (per-run nonsecret settings snapshot) — guarded for existing DBs.
  const runCols = db.query("PRAGMA table_info(chat_runs)").all() as { name?: string }[];
  if (!runCols.some((c) => c.name === "settings")) {
    db.query("ALTER TABLE chat_runs ADD COLUMN settings TEXT").run();
  }
  // Additive column: message ↔ run linkage (which turn produced this row).
  const msgCols = db.query("PRAGMA table_info(chat_messages)").all() as { name?: string }[];
  if (!msgCols.some((c) => c.name === "run_id")) {
    db.query("ALTER TABLE chat_messages ADD COLUMN run_id TEXT").run();
  }
  // Additive column: pinned sessions sort first.
  const sessCols = db.query("PRAGMA table_info(chat_sessions)").all() as { name?: string }[];
  if (!sessCols.some((c) => c.name === "pinned")) {
    db.query("ALTER TABLE chat_sessions ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0").run();
  }
  // Mirrored backend agent session: which CLI holds it + its resume/delete ref.
  if (!sessCols.some((c) => c.name === "agent_cli")) {
    db.query("ALTER TABLE chat_sessions ADD COLUMN agent_cli TEXT").run();
    db.query("ALTER TABLE chat_sessions ADD COLUMN agent_ref TEXT").run();
  }
  if (!sessCols.some((c) => c.name === "agent_model")) {
    db.query("ALTER TABLE chat_sessions ADD COLUMN agent_model TEXT").run();
  }
  // Additive canonical server identity columns (v2) — guarded for existing v1 DBs.
  const srvCols = db.query("PRAGMA table_info(servers)").all() as { name?: string }[];
  if (!srvCols.some((c) => c.name === "server_id")) {
    db.query("ALTER TABLE servers ADD COLUMN server_id TEXT").run();
  }
  if (!srvCols.some((c) => c.name === "panel_id")) {
    db.query("ALTER TABLE servers ADD COLUMN panel_id INTEGER").run();
  }
  if (!srvCols.some((c) => c.name === "panel_identifier")) {
    db.query("ALTER TABLE servers ADD COLUMN panel_identifier TEXT").run();
  }
  if (!srvCols.some((c) => c.name === "panel_uuid")) {
    db.query("ALTER TABLE servers ADD COLUMN panel_uuid TEXT").run();
  }
  if (!srvCols.some((c) => c.name === "environment")) {
    db.query("ALTER TABLE servers ADD COLUMN environment TEXT NOT NULL DEFAULT 'production'").run();
  }
  migrate(db);
  // Orphan cleanup (idempotent): legacy rows from the FK-off era cannot survive
  // enforcement — remove them before the flag goes on.
  db.exec(`
    DELETE FROM chat_messages WHERE session_id NOT IN (SELECT id FROM chat_sessions);
    DELETE FROM chat_runs WHERE session_id NOT IN (SELECT id FROM chat_sessions);
    DELETE FROM chat_sessions WHERE server_uuid NOT IN (SELECT uuid FROM servers);
    DELETE FROM server_memories WHERE server_uuid NOT IN (SELECT uuid FROM servers);
    DELETE FROM execution_logs WHERE server_uuid NOT IN (SELECT uuid FROM servers);
    DELETE FROM server_workspaces WHERE server_uuid NOT IN (SELECT uuid FROM servers);
    DELETE FROM tool_approvals WHERE server_uuid NOT IN (SELECT uuid FROM servers);
    DELETE FROM operation_approvals WHERE server_uuid NOT IN (SELECT uuid FROM servers);
    DELETE FROM audit_events WHERE server_uuid NOT IN (SELECT uuid FROM servers);
    DELETE FROM sftp_configs WHERE server_uuid NOT IN (SELECT uuid FROM servers);
    DELETE FROM knowledge_relations WHERE server_uuid NOT IN (SELECT uuid FROM servers);
    DELETE FROM knowledge_entities WHERE server_uuid NOT IN (SELECT uuid FROM servers);
    DELETE FROM knowledge_claims WHERE server_uuid NOT IN (SELECT uuid FROM servers);
    DELETE FROM knowledge_documents_fts WHERE server_uuid NOT IN (SELECT uuid FROM servers);
    DELETE FROM knowledge_documents WHERE server_uuid NOT IN (SELECT uuid FROM servers);
    DELETE FROM orchestrator_steps WHERE server_uuid NOT IN (SELECT uuid FROM servers);
    DELETE FROM orchestrator_jobs WHERE server_uuid NOT IN (SELECT uuid FROM servers);
    DELETE FROM scheduled_tasks WHERE server_uuid NOT IN (SELECT uuid FROM servers);
  `);
  db.exec("PRAGMA foreign_keys = ON;");
  // Crash recovery: a fresh open never inherits "running" rows — unfinished
  // runs from a dead daemon are marked interrupted (side effects may have happened).
  const recoverNow = new Date().toISOString();
  db.query("UPDATE chat_runs SET state = 'interrupted', updated_at = ? WHERE state = 'running'").run(
    recoverNow
  );
  db.query(
    "UPDATE orchestrator_jobs SET status = 'interrupted', updated_at = ?, finished_at = ? WHERE status = 'running'"
  ).run(recoverNow, recoverNow);
  // Also cancel any abandoned pending operation approvals from the dead process.
  db.transaction(() => {
    const stale = db
      .query(
        "SELECT id, server_uuid, server_id, session_id, run_id, tool_call_id, capability_id, tool_name FROM operation_approvals WHERE status = 'pending'"
      )
      .all() as {
      id: string;
      server_uuid: string;
      server_id: string;
      session_id: string | null;
      run_id: string;
      tool_call_id: string | null;
      capability_id: string;
      tool_name: string;
    }[];
    if (stale.length === 0) return;
    const upd = db.query(
      "UPDATE operation_approvals SET status = 'cancelled', resolved_at = ? WHERE id = ? AND status = 'pending'"
    );
    const ins = db.query(
      `INSERT INTO audit_events
         (server_uuid, server_id, session_id, run_id, tool_call_id, capability_id, tool_name, event_type, outcome, detail, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'approval', 'cancelled', ?, ?)`
    );
    const cancelDetail = encryptField("cancelled on daemon restart", "audit_events.detail");
    for (const row of stale) {
      if (upd.run(recoverNow, row.id).changes === 1) {
        ins.run(
          row.server_uuid,
          row.server_id,
          row.session_id,
          row.run_id,
          row.tool_call_id,
          row.capability_id,
          row.tool_name,
          cancelDetail,
          recoverNow
        );
      }
    }
  })();
  reconcileInterruptedToolCalls(db);
  migratePlaintextToEncrypted(db);
  migrateKnowledgeToEncrypted(db);
  return db;
}

/**
 * Idempotent one-time migration encrypting legacy plaintext rows in place
 * inside an atomic transaction and truncating WAL frames immediately afterward.
 */
function migratePlaintextToEncrypted(db: Database): void {
  const flag = db.query("SELECT value FROM app_settings WHERE key = 'security.at_rest_v1'").get() as { value: string } | null;
  if (flag?.value === "1") return;

  const encryptCol = (table: string, idCol: string, col: string, aad = `${table}.${col}`) => {
    const rows = db.query(`SELECT ${idCol} AS id, ${col} AS val FROM ${table} WHERE ${col} IS NOT NULL`).all() as {
      id: string | number;
      val: string;
    }[];
    const upd = db.query(`UPDATE ${table} SET ${col} = ? WHERE ${idCol} = ?`);
    for (const r of rows) {
      if (typeof r.val === "string" && !isEncryptedEnvelope(r.val)) {
        upd.run(encryptField(r.val, aad), r.id);
      }
    }
  };

  db.exec("BEGIN IMMEDIATE;");
  try {
    encryptCol("chat_messages", "id", "content");
    encryptCol("chat_sessions", "id", "title");
    encryptCol("server_memories", "id", "content");
    encryptCol("execution_logs", "id", "task");
    encryptCol("execution_logs", "id", "summary");
    encryptCol("servers", "uuid", "panel_url");
    encryptCol("ptero_access_points", "id", "panel_url");
    encryptCol("sftp_configs", "server_uuid", "host");
    encryptCol("sftp_configs", "server_uuid", "username");
    encryptCol("operation_approvals", "id", "args_redacted");
    encryptCol("audit_events", "id", "detail");
    encryptCol("orchestrator_steps", "id", "prompt");
    encryptCol("orchestrator_steps", "id", "output_redacted");
    encryptCol("orchestrator_steps", "id", "error_redacted");
    encryptCol("scheduled_tasks", "id", "prompt");
    encryptCol("scheduled_tasks", "id", "last_error");

    db.query(
      "INSERT INTO app_settings (key, value) VALUES ('security.at_rest_v1', '1') ON CONFLICT(key) DO UPDATE SET value = '1'"
    ).run();
    db.exec("COMMIT;");
  } catch (e) {
    db.exec("ROLLBACK;");
    throw e;
  }
  try {
    db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
  } catch {
    // Non-WAL (:memory:) databases ignore or fail gracefully on checkpoint.
  }
}

/**
 * Encrypt knowledge_documents/claims/entities and wipe plaintext FTS5 shadow tables
 * so search relies purely on decrypted in-memory BM25 without FTS token leakage.
 */
function migrateKnowledgeToEncrypted(db: Database): void {
  const flag = db.query("SELECT value FROM app_settings WHERE key = 'security.knowledge_at_rest_v1'").get() as {
    value: string;
  } | null;
  if (flag?.value === "1") return;

  const encryptCol = (table: string, idCol: string, col: string) => {
    const aad = `${table}.${col}`;
    const rows = db.query(`SELECT ${idCol} AS id, ${col} AS val FROM ${table} WHERE ${col} IS NOT NULL`).all() as {
      id: string | number;
      val: string;
    }[];
    const upd = db.query(`UPDATE ${table} SET ${col} = ? WHERE ${idCol} = ?`);
    for (const r of rows) {
      if (typeof r.val === "string" && !isEncryptedEnvelope(r.val)) {
        upd.run(encryptField(r.val, aad), r.id);
      }
    }
  };

  db.exec("BEGIN IMMEDIATE;");
  try {
    encryptCol("knowledge_documents", "id", "content_redacted");
    encryptCol("knowledge_claims", "id", "statement");
    encryptCol("knowledge_entities", "id", "summary");
    db.query("DELETE FROM knowledge_documents_fts").run();
    db.query(
      "INSERT INTO app_settings (key, value) VALUES ('security.knowledge_at_rest_v1', '1') ON CONFLICT(key) DO UPDATE SET value = '1'"
    ).run();
    db.exec("COMMIT;");
  } catch (e) {
    db.exec("ROLLBACK;");
    throw e;
  }
  try {
    db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
  } catch {
    // ignore for :memory:
  }
}

/**
 * Secondary attachment (MCP): the daemon owns schema, migrations, orphan
 * cleanup, and crash recovery. Validate the store exists and is complete,
 * then attach WITHOUT writing anything - a missing/partial schema must fail
 * loudly ("start the daemon first"), never initialize a second owner.
 */
function attachValidated(db: Database, path: string): Database {
  const requiredTables = [
    "servers",
    "server_memories",
    "execution_logs",
    "chat_sessions",
    "chat_messages",
    "server_workspaces",
    "ptero_access_points",
    "app_settings",
    "chat_runs",
    "tool_approvals",
    "operation_approvals",
    "audit_events",
    "sftp_configs",
    "sftp_known_hosts",
    "knowledge_documents",
    "knowledge_documents_fts",
    "knowledge_claims",
    "knowledge_entities",
    "knowledge_relations",
    "orchestrator_jobs",
    "orchestrator_steps",
    "scheduled_tasks",
  ];
  const tables = new Set(
    (db.query("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((r) => r.name)
  );
  const missing = requiredTables.filter((t) => !tables.has(t));
  const runCols = db.query("PRAGMA table_info(chat_runs)").all() as { name?: string }[];
  const msgCols = db.query("PRAGMA table_info(chat_messages)").all() as { name?: string }[];
  const sessCols = db.query("PRAGMA table_info(chat_sessions)").all() as { name?: string }[];
  const srvCols = db.query("PRAGMA table_info(servers)").all() as { name?: string }[];
  const missingCols: string[] = [];
  if (!sessCols.some((c) => c.name === "pinned")) missingCols.push("chat_sessions.pinned");
  if (!sessCols.some((c) => c.name === "agent_ref")) missingCols.push("chat_sessions.agent_ref");
  if (!sessCols.some((c) => c.name === "agent_model")) missingCols.push("chat_sessions.agent_model");
  if (!runCols.some((c) => c.name === "settings")) missingCols.push("chat_runs.settings");
  if (!msgCols.some((c) => c.name === "run_id")) missingCols.push("chat_messages.run_id");
  if (!srvCols.some((c) => c.name === "server_id")) missingCols.push("servers.server_id");
  if (!srvCols.some((c) => c.name === "panel_identifier")) missingCols.push("servers.panel_identifier");
  if (missing.length > 0 || missingCols.length > 0) {
    db.close();
    throw new Error(
      `coalesce db at '${path}' is missing schema (${[...missing, ...missingCols].join(", ")}) - start the daemon first`
    );
  }
  db.exec("PRAGMA foreign_keys = ON;");
  return db;
}

const SCHEMA_VERSION = 7;

function tableSql(db: Database, name: string): string {
  const row = db
    .query("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(name) as { sql?: string } | null;
  return row?.sql ?? "";
}

/**
 * Rebuild `table` with a widened CHECK. SQLite cannot alter a constraint, so the
 * stored DDL is rewritten (old list -> new list) and the rows are copied across.
 * Reusing the stored DDL keeps the CREATE TABLE above the single source of truth.
 */
function widenCheck(db: Database, table: string, oldTail: string, newTail: string, index: string): void {
  const ddl = tableSql(db, table);
  const widened = ddl.replace(oldTail, newTail);
  if (widened === ddl) throw new Error(`cannot widen ${table}: unexpected DDL`);
  db.exec(`ALTER TABLE ${table} RENAME TO ${table}_v0;`);
  db.exec(widened);
  db.exec(`INSERT INTO ${table} SELECT * FROM ${table}_v0;`);
  db.exec(`DROP TABLE ${table}_v0;`);
  db.exec(index);
}

/**
 * Versioned schema steps (PRAGMA user_version). Each step also checks the stored
 * DDL, so a database that is already current (fresh install) is a no-op.
 *   v1: server_memories.kind gains 'session'; execution_logs.status gains
 *       'investigated' and 'interrupted'.
 * Runs only on the daemon's owner path; the MCP attachment never migrates.
 */
function migrate(db: Database): void {
  const { user_version } = db.query("PRAGMA user_version").get() as { user_version: number };
  if (user_version >= SCHEMA_VERSION) return;
  // Enforcement must be off while a table is dropped and recreated, and the
  // pragma is silently ignored inside a transaction.
  db.exec("PRAGMA foreign_keys = OFF;");
  db.exec("BEGIN IMMEDIATE;");
  try {
    if (user_version < 1) {
      if (!tableSql(db, "server_memories").includes("'session'")) {
        widenCheck(
          db,
          "server_memories",
          "'context')",
          "'context','session')",
          "CREATE INDEX IF NOT EXISTS idx_memories_server ON server_memories(server_uuid);"
        );
      }
      if (!tableSql(db, "execution_logs").includes("'investigated'")) {
        widenCheck(
          db,
          "execution_logs",
          "'rolled_back')",
          "'rolled_back','investigated','interrupted')",
          "CREATE INDEX IF NOT EXISTS idx_execlogs_server ON execution_logs(server_uuid);"
        );
      }
    }
    if (user_version < 2) {
      db.exec(`
        UPDATE servers SET server_id = uuid WHERE server_id IS NULL OR server_id = '';
        UPDATE servers SET panel_identifier = uuid WHERE panel_identifier IS NULL OR panel_identifier = '';
        UPDATE servers SET environment = 'production' WHERE environment IS NULL OR environment = '';
        CREATE UNIQUE INDEX IF NOT EXISTS idx_servers_server_id ON servers(server_id);
        CREATE INDEX IF NOT EXISTS idx_servers_panel_ident ON servers(panel_url, panel_identifier);
      `);
    }
    if (user_version < 3) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS operation_approvals (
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
        CREATE INDEX IF NOT EXISTS idx_op_approvals_lookup ON operation_approvals(server_uuid, run_id, capability_id, args_digest, status);
        CREATE INDEX IF NOT EXISTS idx_op_approvals_server ON operation_approvals(server_id, created_at);
        CREATE TABLE IF NOT EXISTS audit_events (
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
        CREATE INDEX IF NOT EXISTS idx_audit_server ON audit_events(server_id, created_at);
        CREATE INDEX IF NOT EXISTS idx_audit_run ON audit_events(run_id, created_at);
      `);
    }
    if (user_version < 4) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS sftp_configs (
          server_uuid TEXT PRIMARY KEY REFERENCES servers(uuid),
          host TEXT NOT NULL,
          port INTEGER NOT NULL DEFAULT 2022,
          username TEXT NOT NULL,
          credentials_ref TEXT NOT NULL,
          read_only INTEGER NOT NULL DEFAULT 1,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS sftp_known_hosts (
          host TEXT NOT NULL,
          port INTEGER NOT NULL,
          algorithm TEXT NOT NULL,
          fingerprint TEXT NOT NULL,
          pinned_at TEXT NOT NULL,
          PRIMARY KEY (host, port)
        );
      `);
    }
    if (user_version < 5) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS knowledge_documents (
          id TEXT PRIMARY KEY,
          server_uuid TEXT NOT NULL REFERENCES servers(uuid),
          server_id TEXT NOT NULL,
          path TEXT NOT NULL,
          title TEXT NOT NULL,
          format TEXT NOT NULL CHECK (format IN ('markdown','json','csv')),
          scope TEXT NOT NULL,
          classification TEXT NOT NULL CHECK (classification IN ('public_server','operator_internal','sensitive_local')),
          status TEXT NOT NULL CHECK (status IN ('candidate','reviewed','published','archived')),
          content_hash TEXT NOT NULL,
          content_redacted TEXT NOT NULL,
          source_ref TEXT,
          source_path TEXT,
          created_by TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          reviewed_at TEXT,
          UNIQUE (server_uuid, path)
        );
        CREATE INDEX IF NOT EXISTS idx_kdocs_server ON knowledge_documents(server_uuid, status, scope);
        CREATE VIRTUAL TABLE IF NOT EXISTS knowledge_documents_fts USING fts5(
          doc_id UNINDEXED,
          server_uuid UNINDEXED,
          title,
          path,
          scope,
          content_redacted
        );
        CREATE TABLE IF NOT EXISTS knowledge_claims (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          doc_id TEXT NOT NULL REFERENCES knowledge_documents(id),
          server_uuid TEXT NOT NULL REFERENCES servers(uuid),
          tag TEXT NOT NULL CHECK (tag IN ('observed','owner','inferred')),
          confidence REAL NOT NULL DEFAULT 0.7,
          statement TEXT NOT NULL,
          evidence_ref TEXT,
          status TEXT NOT NULL CHECK (status IN ('candidate','verified','rejected')),
          created_at TEXT NOT NULL,
          reviewed_at TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_kclaims_doc ON knowledge_claims(doc_id);
        CREATE INDEX IF NOT EXISTS idx_kclaims_server ON knowledge_claims(server_uuid, status);
        CREATE TABLE IF NOT EXISTS knowledge_entities (
          id TEXT PRIMARY KEY,
          server_uuid TEXT NOT NULL REFERENCES servers(uuid),
          entity_type TEXT NOT NULL,
          name TEXT NOT NULL,
          summary TEXT NOT NULL DEFAULT '',
          updated_at TEXT NOT NULL,
          UNIQUE (server_uuid, entity_type, name)
        );
        CREATE INDEX IF NOT EXISTS idx_kentities_server ON knowledge_entities(server_uuid, entity_type);
        CREATE TABLE IF NOT EXISTS knowledge_relations (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          server_uuid TEXT NOT NULL REFERENCES servers(uuid),
          from_entity_id TEXT NOT NULL REFERENCES knowledge_entities(id),
          to_entity_id TEXT NOT NULL REFERENCES knowledge_entities(id),
          relation TEXT NOT NULL,
          evidence_doc_id TEXT REFERENCES knowledge_documents(id),
          created_at TEXT NOT NULL,
          UNIQUE (server_uuid, from_entity_id, to_entity_id, relation)
        );
        CREATE INDEX IF NOT EXISTS idx_krels_server ON knowledge_relations(server_uuid);
      `);
    }
    if (user_version < 6) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS orchestrator_jobs (
          id TEXT PRIMARY KEY,
          server_uuid TEXT NOT NULL REFERENCES servers(uuid),
          server_id TEXT NOT NULL,
          title TEXT NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('pending','running','succeeded','failed','cancelled','interrupted')),
          mutating INTEGER NOT NULL DEFAULT 0,
          created_by TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          started_at TEXT,
          finished_at TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_ojobs_server ON orchestrator_jobs(server_uuid, status, created_at);
        CREATE TABLE IF NOT EXISTS orchestrator_steps (
          id TEXT PRIMARY KEY,
          job_id TEXT NOT NULL REFERENCES orchestrator_jobs(id),
          server_uuid TEXT NOT NULL REFERENCES servers(uuid),
          step_index INTEGER NOT NULL,
          name TEXT NOT NULL,
          harness_id TEXT,
          prompt TEXT NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('pending','running','succeeded','failed','cancelled','skipped')),
          attempts INTEGER NOT NULL DEFAULT 0,
          max_retries INTEGER NOT NULL DEFAULT 0,
          output_redacted TEXT,
          error_redacted TEXT,
          started_at TEXT,
          finished_at TEXT,
          UNIQUE (job_id, step_index)
        );
        CREATE INDEX IF NOT EXISTS idx_osteps_job ON orchestrator_steps(job_id, step_index);
      `);
    }
    if (user_version < 7) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS scheduled_tasks (
          id TEXT PRIMARY KEY,
          server_uuid TEXT NOT NULL REFERENCES servers(uuid),
          name TEXT NOT NULL,
          interval_seconds INTEGER NOT NULL,
          mode TEXT NOT NULL CHECK (mode IN ('desktop_only','always')) DEFAULT 'desktop_only',
          enabled INTEGER NOT NULL DEFAULT 1,
          mutating INTEGER NOT NULL DEFAULT 0,
          harness_id TEXT,
          prompt TEXT NOT NULL,
          lease_owner TEXT,
          lease_until TEXT,
          next_run_at TEXT NOT NULL,
          last_run_at TEXT,
          last_status TEXT,
          last_error TEXT,
          retry_count INTEGER NOT NULL DEFAULT 0,
          max_retries INTEGER NOT NULL DEFAULT 2,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_sched_due ON scheduled_tasks(enabled, next_run_at);
      `);
    }
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION};`);
    db.exec("COMMIT;");
  } catch (e) {
    db.exec("ROLLBACK;");
    throw e;
  }
}
