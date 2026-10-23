// I2 gate (.agents/docs/frozen-latency-plan.md): the daemon owns schema,
// migrations, orphan cleanup, and crash recovery. A secondary (MCP) handle
// attaches WITHOUT any of those writes; a missing/partial schema fails
// loudly instead of initializing a second owner.

import { test, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initDb } from "./index";
import { createSession, createRun, upsertServer } from "./queries";

const SERVER = { name: "n", panelUrl: "http://p", nodeId: null, uuid: "fake-server", credentialsRef: "r" };

test("secondary attachment never recovers, migrates, or cleans", () => {
  const dir = mkdtempSync(join(tmpdir(), "coalesce-attach-"));
  const file = join(dir, "coalesce.db");
  const owner = initDb(file);
  let sessionId = "";
  try {
    upsertServer(owner, SERVER);
    const s = createSession(owner, "fake-server");
    sessionId = s.id;
    createRun(owner, sessionId, "fake-server"); // state: running
    expect(owner.query("PRAGMA busy_timeout").get()).toEqual({ timeout: 5000 }); // sqlite column name: timeout
  } finally {
    owner.close();
  }
  const second = initDb(file, { recover: false });
  try {
    // No crash recovery on attach: the daemon's live run stays running.
    const row = second.query("SELECT state FROM chat_runs WHERE session_id = ?").get(sessionId) as { state: string };
    expect(row.state).toBe("running");
    expect(second.query("PRAGMA busy_timeout").get()).toEqual({ timeout: 5000 });
    expect(second.query("PRAGMA foreign_keys").get()).toEqual({ foreign_keys: 1 });
  } finally {
    second.close();
  }
  // Owner reopen with default options still interrupts stale running rows.
  const reopened = initDb(file);
  try {
    const row = reopened.query("SELECT state FROM chat_runs WHERE session_id = ?").get(sessionId) as { state: string };
    expect(row.state).toBe("interrupted");
  } finally {
    reopened.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("attachment refuses a missing or partial schema without creating it", () => {
  const dir = mkdtempSync(join(tmpdir(), "coalesce-attach-absent-"));
  try {
    const missing = join(dir, "absent.db");
    expect(() => initDb(missing, { recover: false })).toThrow(/start the daemon first/);
    expect(existsSync(missing)).toBe(false); // refused before open - no file materialized

    const partial = join(dir, "partial.db");
    const raw = new Database(partial, { create: true });
    raw.exec("CREATE TABLE servers (id INTEGER PRIMARY KEY);");
    raw.close();
    expect(() => initDb(partial, { recover: false })).toThrow(/start the daemon first/);
    const check = new Database(partial, { create: true });
    try {
      // Refused attach must not initialize the partial schema either.
      expect(check.query("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'chat_runs'").get()).toEqual({ n: 0 });
    } finally {
      check.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
