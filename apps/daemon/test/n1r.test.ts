import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initDb, type Db } from "../src/db";
import { upsertServer, promptMemories } from "../src/db/queries";
import { decryptField } from "../src/security/envelope";
import { turnStatus } from "../src/session/distill";

const open: { db: Database; dir: string }[] = [];
function tmp(): string {
  const dir = mkdtempSync(join(tmpdir(), "coalesce-n1r-"));
  return dir;
}
afterEach(() => {
  for (const { db, dir } of open.splice(0)) {
    try { db.close(); } catch {}
    rmSync(dir, { recursive: true, force: true });
  }
});

/** A database exactly as shipped before this change: old CHECKs, user_version 0. */
function legacyDb(): { path: string; dir: string } {
  const dir = tmp();
  const path = join(dir, "legacy.db");
  const db = new Database(path, { create: true });
  db.exec(`
    CREATE TABLE servers (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, panel_url TEXT NOT NULL, node_id INTEGER, uuid TEXT NOT NULL UNIQUE, credentials_ref TEXT NOT NULL);
    CREATE TABLE server_memories (id INTEGER PRIMARY KEY AUTOINCREMENT, server_uuid TEXT NOT NULL REFERENCES servers(uuid), kind TEXT NOT NULL CHECK (kind IN ('bugfix','anomaly','context')), content TEXT NOT NULL, created_at TEXT NOT NULL);
    CREATE TABLE execution_logs (id INTEGER PRIMARY KEY AUTOINCREMENT, server_uuid TEXT NOT NULL REFERENCES servers(uuid), task TEXT NOT NULL, summary TEXT NOT NULL, status TEXT NOT NULL CHECK (status IN ('success','failed','rolled_back')), created_at TEXT NOT NULL);
    CREATE INDEX idx_memories_server ON server_memories(server_uuid);
    CREATE INDEX idx_execlogs_server ON execution_logs(server_uuid);
    INSERT INTO servers (name, panel_url, uuid, credentials_ref) VALUES ('s', 'http://p', 'u1', 'r');
    INSERT INTO server_memories (server_uuid, kind, content, created_at) VALUES ('u1', 'bugfix', 'old bugfix', 't1'), ('u1', 'context', 'old context', 't2');
    INSERT INTO execution_logs (server_uuid, task, summary, status, created_at) VALUES ('u1', 'task', 'sum', 'rolled_back', 't3');
  `);
  db.close();
  return { path, dir };
}

function fresh(): { db: Db; dir: string } {
  const dir = tmp();
  const db = initDb(join(dir, "c.db"));
  open.push({ db, dir });
  return { db, dir };
}

describe("schema migration v1", () => {
  test("a legacy database upgrades and keeps every row", () => {
    const { path, dir } = legacyDb();
    const db = initDb(path);
    open.push({ db, dir });
    const rawMems = db.query("SELECT kind, content FROM server_memories ORDER BY id").all() as { kind: string; content: string }[];
    expect(rawMems.every((m) => m.content.startsWith("enc:v1:"))).toBe(true);
    expect(rawMems.map((m) => ({ kind: m.kind, content: decryptField(m.content, "server_memories.content") }))).toEqual([
      { kind: "bugfix", content: "old bugfix" },
      { kind: "context", content: "old context" },
    ]);
    expect(db.query("SELECT status FROM execution_logs").all()).toEqual([{ status: "rolled_back" }]);
    expect((db.query("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(7);
  });

  test("the upgraded tables accept the new values and still reject junk", () => {
    const { path, dir } = legacyDb();
    const db = initDb(path);
    open.push({ db, dir });
    const mem = (k: string) =>
      db.query("INSERT INTO server_memories (server_uuid, kind, content, created_at) VALUES ('u1', ?, 'x', 't')").run(k);
    const log = (s: string) =>
      db.query("INSERT INTO execution_logs (server_uuid, task, summary, status, created_at) VALUES ('u1', 't', 's', ?, 't')").run(s);
    expect(() => mem("session")).not.toThrow();
    expect(() => log("investigated")).not.toThrow();
    expect(() => log("interrupted")).not.toThrow();
    expect(() => mem("nonsense")).toThrow();
    expect(() => log("nonsense")).toThrow();
  });

  test("indexes survive the rebuild", () => {
    const { path, dir } = legacyDb();
    const db = initDb(path);
    open.push({ db, dir });
    const names = (db.query("SELECT name FROM sqlite_master WHERE type = 'index'").all() as { name: string }[]).map((r) => r.name);
    expect(names).toContain("idx_memories_server");
    expect(names).toContain("idx_execlogs_server");
  });

  test("running it again changes nothing", () => {
    const { path, dir } = legacyDb();
    initDb(path).close();
    const db = initDb(path);
    open.push({ db, dir });
    expect((db.query("SELECT COUNT(*) AS n FROM server_memories").get() as { n: number }).n).toBe(2);
    expect((db.query("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(7);
  });

  test("a fresh database is created current", () => {
    const { db } = fresh();
    expect((db.query("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(7);
    expect(() =>
      db.query("INSERT INTO servers (name, panel_url, uuid, credentials_ref) VALUES ('s','p','u','r')").run()
    ).not.toThrow();
    expect(() =>
      db.query("INSERT INTO server_memories (server_uuid, kind, content, created_at) VALUES ('u','session','x','t')").run()
    ).not.toThrow();
  });

  test("foreign keys are enforced again after the migration", () => {
    const { path, dir } = legacyDb();
    const db = initDb(path);
    open.push({ db, dir });
    expect((db.query("PRAGMA foreign_keys").get() as { foreign_keys: number }).foreign_keys).toBe(1);
    expect(() =>
      db.query("INSERT INTO server_memories (server_uuid, kind, content, created_at) VALUES ('missing','bugfix','x','t')").run()
    ).toThrow();
  });
});

describe("turnStatus", () => {
  test("a confirmed change is success", () => expect(turnStatus("succeeded", true, true)).toBe("success"));
  test("an attempt with no confirmed change is failed", () => expect(turnStatus("succeeded", false, true)).toBe("failed"));
  test("investigation only is investigated", () => expect(turnStatus("succeeded", false, false)).toBe("investigated"));
  test("a stop wins even when a change landed", () => expect(turnStatus("interrupted", true, true)).toBe("interrupted"));
  test("a failed run is failed even when a change landed", () => expect(turnStatus("failed", true, true)).toBe("failed"));
});

describe("promptMemories", () => {
  function seed(db: Db) {
    upsertServer(db, { name: "s", panelUrl: "http://p", uuid: "u1", credentialsRef: "r" });
    const ins = db.query("INSERT INTO server_memories (server_uuid, kind, content, created_at) VALUES ('u1', ?, ?, 't')");
    return ins;
  }

  test("a flood of session notes cannot evict operator memories", () => {
    const { db } = fresh();
    const ins = seed(db);
    ins.run("bugfix", "the one bugfix");
    for (let i = 0; i < 40; i++) ins.run("session", `note ${i}`);
    const got = promptMemories(db, "u1");
    expect(got.some((m) => m.content === "the one bugfix")).toBe(true);
    expect(got.filter((m) => m.kind === "session")).toHaveLength(5);
  });

  test("keeps the newest session notes and the newest others", () => {
    const { db } = fresh();
    const ins = seed(db);
    for (let i = 0; i < 30; i++) ins.run("context", `ctx ${i}`);
    for (let i = 0; i < 8; i++) ins.run("session", `note ${i}`);
    const got = promptMemories(db, "u1");
    expect(got.filter((m) => m.kind !== "session")).toHaveLength(25);
    expect(got.filter((m) => m.kind !== "session")[0].content).toBe("ctx 29");
    expect(got.filter((m) => m.kind === "session").map((m) => m.content)).toEqual(["note 7", "note 6", "note 5", "note 4", "note 3"]);
  });

  test("is ordered newest first overall and scoped to one server", () => {
    const { db } = fresh();
    const ins = seed(db);
    upsertServer(db, { name: "o", panelUrl: "http://p", uuid: "u2", credentialsRef: "r" });
    ins.run("context", "a");
    ins.run("session", "b");
    db.query("INSERT INTO server_memories (server_uuid, kind, content, created_at) VALUES ('u2','context','other','t')").run();
    const got = promptMemories(db, "u1");
    expect(got.map((m) => m.content)).toEqual(["b", "a"]);
  });

  test("an empty store yields nothing", () => {
    const { db } = fresh();
    seed(db);
    expect(promptMemories(db, "u1")).toEqual([]);
  });
});
