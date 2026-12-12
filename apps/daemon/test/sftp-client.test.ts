import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initDb } from "../src/db";
import {
  deleteKnownHost,
  deleteServer,
  getKnownHost,
  getSftpConfig,
  isCredentialRefInUse,
  listKnownHosts,
  upsertServer,
  upsertSftpConfig,
} from "../src/db/queries";
import {
  computeHostKeyFingerprint,
  discoverSftpDetails,
  sftpCredentialRef,
  verifyHostKeyTofu,
} from "../src/sftp/client";

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()?.();
});

function setupDb(prefix: string) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const dbPath = join(dir, "test.db");
  const db = initDb(dbPath);
  upsertServer(db, {
    name: "Alpha",
    panelUrl: "https://panel.example.test",
    uuid: "srv-1",
    serverId: "canon-1",
    credentialsRef: "ptero/p1/client",
  });
  cleanups.push(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { db, dbPath, dir };
}

describe("native SFTP client & TOFU host pinning (schema v4)", () => {
  test("migrates v3 database to v4 creating sftp_configs and sftp_known_hosts", () => {
    const dir = mkdtempSync(join(tmpdir(), "coalesce-v3-v4-"));
    const dbPath = join(dir, "v3.db");
    const raw = new Database(dbPath);
    raw.exec(`
      CREATE TABLE servers (
        id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, panel_url TEXT NOT NULL,
        node_id INTEGER, uuid TEXT NOT NULL UNIQUE, credentials_ref TEXT NOT NULL,
        server_id TEXT, panel_id INTEGER, panel_identifier TEXT, panel_uuid TEXT,
        environment TEXT NOT NULL DEFAULT 'production'
      );
      CREATE TABLE server_memories (id INTEGER PRIMARY KEY AUTOINCREMENT, server_uuid TEXT NOT NULL REFERENCES servers(uuid), kind TEXT NOT NULL CHECK (kind IN ('bugfix','anomaly','context','session')), content TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE TABLE execution_logs (id INTEGER PRIMARY KEY AUTOINCREMENT, server_uuid TEXT NOT NULL REFERENCES servers(uuid), task TEXT NOT NULL, summary TEXT NOT NULL, status TEXT NOT NULL CHECK (status IN ('success','failed','rolled_back','investigated','interrupted')), created_at TEXT NOT NULL);
      CREATE TABLE chat_sessions (id TEXT PRIMARY KEY, server_uuid TEXT NOT NULL REFERENCES servers(uuid), title TEXT NOT NULL DEFAULT 'New session', created_at TEXT NOT NULL, updated_at TEXT NOT NULL, compacted_at TEXT, context_tokens INTEGER NOT NULL DEFAULT 0, pinned INTEGER NOT NULL DEFAULT 0, agent_cli TEXT, agent_ref TEXT, agent_model TEXT);
      CREATE TABLE chat_messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL REFERENCES chat_sessions(id), role TEXT NOT NULL CHECK (role IN ('system','user','assistant','tool')), content TEXT NOT NULL, agent_visible INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, run_id TEXT);
      CREATE TABLE server_workspaces (server_uuid TEXT PRIMARY KEY REFERENCES servers(uuid), path TEXT NOT NULL, setup_done INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL);
      CREATE TABLE ptero_access_points (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, panel_url TEXT NOT NULL, client_key_ref TEXT NOT NULL, app_key_ref TEXT, created_at TEXT NOT NULL);
      CREATE TABLE app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE chat_runs (id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES chat_sessions(id), server_uuid TEXT NOT NULL, state TEXT NOT NULL CHECK (state IN ('running','succeeded','failed','interrupted')), created_at TEXT NOT NULL, updated_at TEXT NOT NULL, settings TEXT);
      CREATE TABLE tool_approvals (id TEXT PRIMARY KEY, server_uuid TEXT NOT NULL REFERENCES servers(uuid), run_id TEXT NOT NULL, tool TEXT NOT NULL, canonical_args TEXT NOT NULL, consumed_at TEXT, created_at TEXT NOT NULL);
      CREATE TABLE operation_approvals (id TEXT PRIMARY KEY, server_uuid TEXT NOT NULL REFERENCES servers(uuid), server_id TEXT NOT NULL, session_id TEXT, run_id TEXT NOT NULL, tool_call_id TEXT, capability_id TEXT NOT NULL, tool_name TEXT NOT NULL, args_digest TEXT NOT NULL, args_redacted TEXT NOT NULL, status TEXT NOT NULL CHECK (status IN ('pending','approved','denied','expired','cancelled','consumed')), created_at TEXT NOT NULL, expires_at TEXT NOT NULL, resolved_at TEXT, consumed_at TEXT);
      CREATE TABLE audit_events (id INTEGER PRIMARY KEY AUTOINCREMENT, server_uuid TEXT NOT NULL REFERENCES servers(uuid), server_id TEXT NOT NULL, session_id TEXT, run_id TEXT, tool_call_id TEXT, capability_id TEXT, tool_name TEXT, event_type TEXT NOT NULL, outcome TEXT NOT NULL, detail TEXT, created_at TEXT NOT NULL);
      PRAGMA user_version = 3;
    `);
    raw.close();

    const db = initDb(dbPath);
    cleanups.push(() => {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    });

    expect((db.query("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(6);
    const tables = (db.query("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((r) => r.name);
    expect(tables).toContain("sftp_configs");
    expect(tables).toContain("sftp_known_hosts");
  });

  test("verifyHostKeyTofu pins on first sight, verifies match, rejects mismatch, and allows reset", () => {
    const { db } = setupDb("coalesce-tofu-");
    const key1 = Buffer.from("host-key-bytes-1");
    const key2 = Buffer.from("host-key-bytes-2");

    const first = verifyHostKeyTofu(db, "Node1.Example.Test", 2022, key1, "ssh-ed25519");
    expect(first).toEqual({
      ok: true,
      pinnedNew: true,
      fingerprint: computeHostKeyFingerprint(key1),
    });
    expect(getKnownHost(db, "node1.example.test", 2022)?.algorithm).toBe("ssh-ed25519");

    const repeat = verifyHostKeyTofu(db, "node1.example.test", 2022, key1);
    expect(repeat.ok).toBe(true);
    if (repeat.ok) expect(repeat.pinnedNew).toBe(false);

    const mismatch = verifyHostKeyTofu(db, "node1.example.test", 2022, key2);
    expect(mismatch.ok).toBe(false);
    if (!mismatch.ok) {
      expect(mismatch.expectedFingerprint).toBe(computeHostKeyFingerprint(key1));
      expect(mismatch.actualFingerprint).toBe(computeHostKeyFingerprint(key2));
    }

    expect(deleteKnownHost(db, "node1.example.test", 2022)).toBe(true);
    expect(listKnownHosts(db)).toEqual([]);
    const repin = verifyHostKeyTofu(db, "node1.example.test", 2022, key2);
    expect(repin.ok).toBe(true);
    if (repin.ok) expect(repin.pinnedNew).toBe(true);
  });

  test("discoverSftpDetails extracts Pterodactyl sftp_details safely", () => {
    expect(
      discoverSftpDetails({
        attributes: {
          identifier: "c76d343a",
          sftp_details: { ip: "node01.example.test", port: 2022 },
        },
      })
    ).toEqual({ host: "node01.example.test", port: 2022, identifier: "c76d343a" });

    expect(discoverSftpDetails({ attributes: { sftp_details: { ip: "", port: 2022 } } })).toBeNull();
    expect(discoverSftpDetails({ attributes: { sftp_details: { ip: "x", port: 99999 } } })).toBeNull();
    expect(discoverSftpDetails(null)).toBeNull();
  });

  test("sftp config defaults readOnly=true, uses separate credential ref, and cascades on deleteServer", () => {
    const { db } = setupDb("coalesce-sftp-cfg-");
    const ref = sftpCredentialRef("canon-1");
    expect(ref).toBe("sftp/canon-1/password");

    const cfg = upsertSftpConfig(db, {
      serverUuid: "srv-1",
      host: "node01.example.test",
      port: 2022,
      username: "admin.c76d343a",
      credentialsRef: ref,
    });
    expect(cfg.readOnly).toBe(true);
    expect(isCredentialRefInUse(db, ref)).toBe(true);

    expect(deleteServer(db, "srv-1")).toBe(true);
    expect(getSftpConfig(db, "srv-1")).toBeNull();
    expect(isCredentialRefInUse(db, ref)).toBe(false);
  });
});
