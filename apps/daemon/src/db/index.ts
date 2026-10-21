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
  return db;
}
