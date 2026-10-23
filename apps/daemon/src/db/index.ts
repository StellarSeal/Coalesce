import { Database } from "bun:sqlite";

export type Db = Database;

/** Open (or create) the SQLite store and ensure schema. Idempotent. */
export function initDb(path: string): Db {
  const db = new Database(path, { create: true });
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec(`
    CREATE TABLE IF NOT EXISTS servers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      panel_url TEXT NOT NULL,
      node_id INTEGER,
      uuid TEXT NOT NULL UNIQUE,
      credentials_ref TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS server_memories (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      server_uuid TEXT NOT NULL REFERENCES servers(uuid),
      kind TEXT NOT NULL CHECK (kind IN ('bugfix','anomaly','context')),
      content TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS execution_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      server_uuid TEXT NOT NULL REFERENCES servers(uuid),
      task TEXT NOT NULL,
      summary TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('success','failed','rolled_back')),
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
  // Orphan cleanup (idempotent): legacy rows from the FK-off era cannot survive
  // enforcement — remove them before the flag goes on.
  db.exec(`
    DELETE FROM chat_messages WHERE session_id NOT IN (SELECT id FROM chat_sessions);
    DELETE FROM chat_runs WHERE session_id NOT IN (SELECT id FROM chat_sessions);
    DELETE FROM chat_sessions WHERE server_uuid NOT IN (SELECT uuid FROM servers);
    DELETE FROM server_memories WHERE server_uuid NOT IN (SELECT uuid FROM servers);
    DELETE FROM execution_logs WHERE server_uuid NOT IN (SELECT uuid FROM servers);
    DELETE FROM server_workspaces WHERE server_uuid NOT IN (SELECT uuid FROM servers);
  `);
  db.exec("PRAGMA foreign_keys = ON;");
  // Crash recovery: a fresh open never inherits "running" rows — unfinished
  // runs from a dead daemon are marked interrupted (side effects may have happened).
  db.query("UPDATE chat_runs SET state = 'interrupted', updated_at = ? WHERE state = 'running'").run(
    new Date().toISOString()
  );
  return db;
}
