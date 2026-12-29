import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initDb } from "../src/db";
import { deleteServer, upsertServer } from "../src/db/queries";
import {
  consumeOperationApproval,
  createOperationApproval,
  listAuditEvents,
  listOperationApprovals,
} from "../src/capabilities/audit";
import {
  autoApproveForRun,
  consumeApproval,
  denyPendingApproval,
  denyPendingForRun,
  grantPendingApproval,
  listPendingApprovals,
  recordApproval,
  requestInteractiveApproval,
  resetPendingApprovals,
} from "../src/agent/approval";
import { redact } from "../src/security/redact";

const cleanups: Array<() => void> = [];

afterEach(() => {
  resetPendingApprovals();
  while (cleanups.length) cleanups.pop()?.();
});

function setupDb(prefix: string) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const path = join(dir, "test.db");
  const db = initDb(path);
  upsertServer(db, {
    name: "Alpha",
    panelUrl: "https://panel.example.test",
    uuid: "srv-uuid-1",
    serverId: "srv-canon-1",
    credentialsRef: "ptero/p1/client",
  });
  cleanups.push(() => {
    try {
      db.close();
    } catch {
      // already closed
    }
    rmSync(dir, { recursive: true, force: true });
  });
  return { db, path, dir };
}

describe("durable approval and audit store (schema v3)", () => {
  test("migrates v2 database to v3 creating operation_approvals and audit_events", () => {
    const dir = mkdtempSync(join(tmpdir(), "coalesce-v2-v3-"));
    const dbPath = join(dir, "v2.db");
    const raw = new Database(dbPath);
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
      CREATE TABLE app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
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
      PRAGMA user_version = 2;
    `);
    raw.close();

    const db = initDb(dbPath);
    cleanups.push(() => {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    });

    expect((db.query("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(7);
    const tables = (db.query("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((r) => r.name);
    expect(tables).toContain("operation_approvals");
    expect(tables).toContain("audit_events");
  });

  test("atomic one-use consume, expiry, args digest mismatch, and cross-surface canonical matching", () => {
    const { db } = setupDb("coalesce-op-app-");

    const nowMs = Date.parse("2026-12-12T10:00:00.000Z");
    const rec = createOperationApproval(db, {
      serverUuid: "srv-uuid-1",
      sessionId: "sess-1",
      runId: "run-1",
      toolCallId: "tc-1",
      toolName: "write_file",
      args: { b: 2, a: 1 },
      status: "approved",
      ttlMs: 10_000,
      nowMs,
    });
    expect(rec.serverId).toBe("srv-canon-1");
    expect(rec.capabilityId).toBe("files.write");
    expect(rec.toolName).toBe("write_file");

    // Expired approval cannot be consumed.
    expect(
      consumeOperationApproval(db, {
        serverUuid: "srv-uuid-1",
        runId: "run-1",
        toolName: "file_write",
        args: { a: 1, b: 2 },
        nowIso: "2026-12-12T10:00:11.000Z",
      })
    ).toBe(false);

    // Wrong args digest cannot be consumed.
    expect(
      consumeOperationApproval(db, {
        serverUuid: "srv-uuid-1",
        runId: "run-1",
        toolName: "file_write",
        args: { a: 1, b: 999 },
        nowIso: "2026-12-12T10:00:05.000Z",
      })
    ).toBe(false);

    // Cross-surface MCP alias matches canonical ID files.write with reordered keys; one-use only.
    expect(
      consumeOperationApproval(db, {
        serverUuid: "srv-uuid-1",
        runId: "run-1",
        toolName: "file_write",
        args: { a: 1, b: 2 },
        nowIso: "2026-12-12T10:00:05.000Z",
      })
    ).toBe(true);
    expect(
      consumeOperationApproval(db, {
        serverUuid: "srv-uuid-1",
        runId: "run-1",
        toolName: "write_file",
        args: { b: 2, a: 1 },
        nowIso: "2026-12-12T10:00:05.000Z",
      })
    ).toBe(false);
  });

  test("unknown capabilities fail closed before approval", async () => {
    const { db } = setupDb("coalesce-unk-cap-");

    expect(() => recordApproval(db, "srv-uuid-1", "run-1", "mystery_tool", { x: 1 })).toThrow(/unsupported capability/);
    expect(consumeApproval(db, "srv-uuid-1", "run-1", "mystery_tool", { x: 1 })).toBe(false);
    const allowed = await requestInteractiveApproval("srv-uuid-1", "run-1", "mystery_tool", { x: 1 }, 500, { db });
    expect(allowed).toBe(false);
    expect(listPendingApprovals()).toEqual([]);
  });

  test("a late operator click cannot consume an expired approval before its timer runs", async () => {
    const { db } = setupDb("coalesce-late-approval-");
    const pending = requestInteractiveApproval("srv-uuid-1", "late", "write_file", {}, 5000, { db });
    const [{ id }] = listPendingApprovals();
    db.query("UPDATE operation_approvals SET expires_at = ? WHERE id = ?").run(new Date(0).toISOString(), id);
    expect(grantPendingApproval(id, db).ok).toBe(false);
    expect(await pending).toBe(false);
    expect(listPendingApprovals()).toHaveLength(0);
    const [row] = listOperationApprovals(db, { runId: "late" });
    expect(row.status).toBe("expired");
    expect(row.consumedAt).toBeNull();
    expect(listAuditEvents(db, { runId: "late" })[0].outcome).toBe("expired");
  });

  test("approval cannot be granted without durable storage or a run identity", async () => {
    const { db } = setupDb("coalesce-approval-storage-");
    const call = { serverUuid: "srv-uuid-1", runId: "run-1", tool: "write_file", args: {} };
    expect(autoApproveForRun(undefined, call)).toBe(false);
    expect(autoApproveForRun(db, { ...call, runId: " " })).toBe(false);
    const noDb = requestInteractiveApproval(call.serverUuid, call.runId, call.tool, {}, 5000);
    const noRun = requestInteractiveApproval(call.serverUuid, " ", call.tool, {}, 5000, { db });
    expect(listPendingApprovals()).toHaveLength(0);
    expect(await noDb).toBe(false);
    expect(await noRun).toBe(false);
    expect(listOperationApprovals(db)).toHaveLength(0);
  });

  test("records approved/consumed, denied, expired, and cancelled outcomes distinctly", async () => {
    const { db } = setupDb("coalesce-outcomes-");

    // 1. approved -> consumed
    const pGrant = requestInteractiveApproval("srv-uuid-1", "run-1", "write_file", { path: "a.txt", content: "ok" }, 5000, {
      db,
      sessionId: "sess-1",
      serverId: "srv-canon-1",
      toolCallId: "tc-grant",
    });
    const idGrant = listPendingApprovals()[0].id;
    expect(grantPendingApproval(idGrant, db).ok).toBe(true);
    expect(await pGrant).toBe(true);

    // 2. denied
    const pDeny = requestInteractiveApproval("srv-uuid-1", "run-1", "power", { action: "restart" }, 5000, {
      db,
      sessionId: "sess-1",
      serverId: "srv-canon-1",
      toolCallId: "tc-deny",
    });
    const idDeny = listPendingApprovals()[0].id;
    expect(denyPendingApproval(idDeny, db)).toBe(true);
    expect(await pDeny).toBe(false);

    // 3. expired
    const pExpire = requestInteractiveApproval("srv-uuid-1", "run-1", "send_command", { command: "say hi" }, 25, {
      db,
      sessionId: "sess-1",
      serverId: "srv-canon-1",
      toolCallId: "tc-exp",
    });
    expect(await pExpire).toBe(false);

    // 4. cancelled via abort signal
    const ac = new AbortController();
    const pAbort = requestInteractiveApproval("srv-uuid-1", "run-2", "files_delete", { files: ["old.log"] }, 5000, {
      db,
      sessionId: "sess-2",
      serverId: "srv-canon-1",
      toolCallId: "tc-abort",
      signal: ac.signal,
    });
    ac.abort();
    expect(await pAbort).toBe(false);

    // 5. cancelled via denyPendingForRun
    const pRunCancel = requestInteractiveApproval("srv-uuid-1", "run-3", "backup_create", {}, 5000, {
      db,
      sessionId: "sess-3",
      serverId: "srv-canon-1",
      toolCallId: "tc-runcancel",
    });
    expect(denyPendingForRun("run-3", db)).toBe(1);
    expect(await pRunCancel).toBe(false);

    const byCall = new Map(listOperationApprovals(db, { serverId: "srv-canon-1" }).map((r) => [r.toolCallId, r.status]));
    expect(byCall.get("tc-grant")).toBe("consumed");
    expect(byCall.get("tc-deny")).toBe("denied");
    expect(byCall.get("tc-exp")).toBe("expired");
    expect(byCall.get("tc-abort")).toBe("cancelled");
    expect(byCall.get("tc-runcancel")).toBe("cancelled");

    const auditOutcomes = listAuditEvents(db, { serverId: "srv-canon-1" }).map((e) => e.outcome);
    expect(auditOutcomes).toContain("consumed");
    expect(auditOutcomes).toContain("denied");
    expect(auditOutcomes).toContain("expired");
    expect(auditOutcomes).toContain("cancelled");
  });

  test("redacts JSON quoted secrets and sk- tokens in stored approvals and audit events", () => {
    const { db } = setupDb("coalesce-redact-audit-");
    const jsonSecret = "super_secret_json_token_value";
    const skSecret = "sk-ant-api03-1234567890abcdefghijklmnop";

    expect(redact(`{"api_key":"${jsonSecret}","token":"${skSecret}"}`)).not.toContain(jsonSecret);
    expect(redact(`{"note":"${skSecret}"}`)).not.toContain(skSecret);

    const rec = createOperationApproval(db, {
      serverUuid: "srv-uuid-1",
      runId: "run-r",
      toolName: "write_file",
      args: { path: "config.json", content: `{"api_key":"${jsonSecret}","key":"${skSecret}"}` },
      status: "approved",
    });
    expect(rec.argsRedacted).not.toContain(jsonSecret);
    expect(rec.argsRedacted).not.toContain(skSecret);

    const events = listAuditEvents(db, { runId: "run-r" });
    expect(events.length).toBeGreaterThan(0);
    expect(events.every((e) => !e.detail?.includes(jsonSecret) && !e.detail?.includes(skSecret))).toBe(true);
  });

  test("approval details mask short and escaped fields while matching the original arguments", () => {
    const { db } = setupDb("coalesce-structured-audit-");
    const identity = { serverUuid: "srv-uuid-1", runId: "run-a", toolName: "write_file" };
    const args = { path: "test.yml", config: { password: 'sample-"quoted"', apiKey: "tiny" } };
    const expected = { path: args.path, config: { password: "[redacted]", apiKey: "[redacted]" } };
    createOperationApproval(db, { ...identity, args, status: "approved" });
    const [approval] = listOperationApprovals(db, { runId: identity.runId });
    expect(JSON.parse(approval.argsRedacted)).toEqual(expected);
    expect(consumeOperationApproval(db, { ...identity, args: expected })).toBe(false);
    expect(consumeOperationApproval(db, { ...identity, args })).toBe(true);
    const events = listAuditEvents(db, { runId: identity.runId });
    expect(events).toHaveLength(2);
    for (const event of events) expect(JSON.parse(event.detail!)).toEqual(expected);
  });

  test("deleteServer cascades operation_approvals and audit_events with foreign keys on", () => {
    const { db } = setupDb("coalesce-del-audit-");
    createOperationApproval(db, {
      serverUuid: "srv-uuid-1",
      runId: "run-del",
      toolName: "write_file",
      args: { path: "a.txt", content: "x" },
      status: "approved",
    });
    expect(deleteServer(db, "srv-uuid-1")).toBe(true);
    expect(listOperationApprovals(db, { serverId: "srv-canon-1" })).toEqual([]);
    expect(listAuditEvents(db, { serverId: "srv-canon-1" })).toEqual([]);
  });

  test("new recordApproval writes only to operation_approvals; legacy tool_approvals still consume once", () => {
    const { db } = setupDb("coalesce-legacy-app-");
    recordApproval(db, "srv-uuid-1", "run-v3", "write_file", { path: "secret.yml", content: "token=supersecret123" });
    expect((db.query("SELECT COUNT(*) AS n FROM tool_approvals").get() as { n: number }).n).toBe(0);

    // Simulate a genuinely legacy pre-v3 row inserted directly into tool_approvals.
    db.query(
      "INSERT INTO tool_approvals (id, server_uuid, run_id, tool, canonical_args, created_at) VALUES (?, ?, ?, ?, ?, ?)"
    ).run("legacy-1", "srv-uuid-1", "run-old", "write_file", '{"content":"x","path":"a.txt"}', new Date().toISOString());

    expect(consumeApproval(db, "srv-uuid-1", "run-old", "write_file", { path: "a.txt", content: "x" })).toBe(true);
    expect(consumeApproval(db, "srv-uuid-1", "run-old", "write_file", { path: "a.txt", content: "x" })).toBe(false);
    db.query(
      "INSERT INTO tool_approvals (id, server_uuid, run_id, tool, canonical_args, created_at) VALUES (?, ?, ?, ?, ?, ?)"
    ).run("legacy-expired", "srv-uuid-1", "run-old", "write_file", "{}", new Date(0).toISOString());
    expect(consumeApproval(db, "srv-uuid-1", "run-old", "write_file", {})).toBe(false);
  });

  test("grantPendingApproval fails closed when durable DB persistence fails", async () => {
    const { db } = setupDb("coalesce-db-fail-");
    const p = requestInteractiveApproval("srv-uuid-1", "run-f", "write_file", { path: "a.txt", content: "x" }, 5000, {
      db,
      sessionId: "sess-f",
      serverId: "srv-canon-1",
    });
    const pendingId = listPendingApprovals()[0].id;
    db.close();

    const grant = grantPendingApproval(pendingId, db);
    expect(grant.ok).toBe(false);
    expect(grant.reason).toMatch(/failed to persist/i);
    expect(await p).toBe(false);
  });

  test("cancellation and expiration clean up pending state and resolve false even if DB is closed", async () => {
    const { db } = setupDb("coalesce-db-fail-cancel-");
    const ac = new AbortController();
    const pAbort = requestInteractiveApproval("srv-uuid-1", "run-fc", "write_file", { path: "a.txt", content: "x" }, 5000, {
      db,
      sessionId: "sess-fc",
      serverId: "srv-canon-1",
      signal: ac.signal,
    });
    const pDeny = requestInteractiveApproval("srv-uuid-1", "run-fd", "power", { action: "restart" }, 5000, {
      db,
      sessionId: "sess-fd",
      serverId: "srv-canon-1",
    });
    const denyId = listPendingApprovals().find((r) => r.runId === "run-fd")!.id;
    db.close();

    ac.abort();
    expect(await pAbort).toBe(false);
    expect(() => denyPendingApproval(denyId, db)).toThrow(/failed to persist/i);
    expect(await pDeny).toBe(false);
    expect(listPendingApprovals()).toEqual([]);
  });

  test("daemon restart recovery cancels abandoned pending approvals and records audit events", () => {
    const { db, path } = setupDb("coalesce-restart-app-");
    const rec = createOperationApproval(db, {
      serverUuid: "srv-uuid-1",
      sessionId: "sess-r",
      runId: "run-r",
      toolCallId: "tc-r",
      toolName: "power",
      args: { action: "restart" },
      status: "pending",
    });
    expect(rec.status).toBe("pending");
    db.close();

    const reopened = initDb(path);
    cleanups.push(() => reopened.close());

    const rows = listOperationApprovals(reopened, { serverId: "srv-canon-1" });
    expect(rows.find((r) => r.id === rec.id)?.status).toBe("cancelled");
    const events = listAuditEvents(reopened, { runId: "run-r" });
    expect(events.some((e) => e.outcome === "cancelled" && e.detail?.includes("daemon restart"))).toBe(true);
  });
});
