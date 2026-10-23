// Durable run records: one row per session turn, terminal state on completion,
// stale "running" rows marked interrupted on reopen, busy sessions reject delete.

import { test, expect } from "bun:test";
import { initDb } from "../db/index";
import type { Db } from "../db";
import { createSession, createRun, upsertServer, setSetting } from "../db/queries";
import { runSessionTurn, withSessionLock, SessionBusyError, isSessionBusy, type SessionDeps } from "./index";
import { startIpcServer } from "../ipc/server";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const mkDeps = (db: Db, root: string, provider: unknown, sessionId: string): SessionDeps => ({
  db,
  provider: provider as never,
  ctx: {
    uuid: "fake-server",
    ws: { root, docsDir: join(root, "docs"), filesDir: join(root, "files"), setupFile: join(root, "absent.json") },
  } as never,
  sessionId,
});

test("turns leave succeeded/failed run rows", async () => {
  const db = initDb(":memory:");
  const root = mkdtempSync(join(tmpdir(), "coalesce-lifecycle-"));
  try {
    mkdirSync(join(root, "docs"));
    upsertServer(db, { name: "n", panelUrl: "http://p", nodeId: null, uuid: "fake-server", credentialsRef: "r" });
    const s = createSession(db, "fake-server");
    const okProvider = { chat: async () => ({ role: "assistant", content: "ok" }) };
    const failProvider = {
      chat: async () => {
        throw new Error("boom");
      },
    };
    await runSessionTurn(mkDeps(db, root, okProvider, s.id), "hello");
    await expect(runSessionTurn(mkDeps(db, root, failProvider, s.id), "boom")).rejects.toThrow("boom");
    const rows = db
      .query("SELECT state FROM chat_runs WHERE session_id = ? ORDER BY created_at")
      .all(s.id) as { state: string }[];
    expect(rows.map((r) => r.state)).toEqual(["succeeded", "failed"]);
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("reopening the db marks stale running rows interrupted", () => {
  const file = join(tmpdir(), `coalesce-stale-${Date.now()}.db`);
  const db = initDb(file);
  upsertServer(db, { name: "n", panelUrl: "http://p", nodeId: null, uuid: "fake-server", credentialsRef: "r" });
    const s = createSession(db, "fake-server");
  createRun(db, s.id, "fake-server");
  db.close();
  const reopened = initDb(file);
  try {
    const row = reopened
      .query("SELECT state FROM chat_runs WHERE session_id = ?")
      .get(s.id) as { state: string };
    expect(row.state).toBe("interrupted");
  } finally {
    reopened.close();
    rmSync(file, { force: true });
  }
});

test("busy session rejects delete over ipc; freed session deletes", async () => {
  const db = initDb(":memory:");
  const root = mkdtempSync(join(tmpdir(), "coalesce-busy-"));
  let release!: () => void;
  const barrier = new Promise<void>((r) => {
    release = r;
  });
  const server = startIpcServer(
    { panelUrl: "", serverUuid: "", ipcPort: 0, logLevel: "error", ipcToken: "", devNoAuth: true },
    { db, shutdown: () => {} }
  );
  try {
    mkdirSync(join(root, "docs"));
    upsertServer(db, { name: "n", panelUrl: "http://p", nodeId: null, uuid: "fake-server", credentialsRef: "r" });
    const s = createSession(db, "fake-server");
    const provider = { chat: async () => { await barrier; return { role: "assistant", content: "reply" }; } };
    const turn = runSessionTurn(mkDeps(db, root, provider, s.id), "hold");
    expect(isSessionBusy(s.id)).toBe(true);
    const base = `http://localhost:${server.port}`;
    const busy = await fetch(`${base}/sessions`, {
      method: "DELETE",
      body: JSON.stringify({ ids: [s.id] }),
    });
    expect(busy.status).toBe(409);
    release();
    await turn;
    expect(isSessionBusy(s.id)).toBe(false);
    const freed = await fetch(`${base}/sessions`, {
      method: "DELETE",
      body: JSON.stringify({ ids: [s.id] }),
    });
    expect(freed.status).toBe(200);
    expect((await freed.json()).data.deleted).toBe(3); // 2 messages + 1 session
  } finally {
    server.stop();
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("turn messages link to their run row", async () => {
  const db = initDb(":memory:");
  const root = mkdtempSync(join(tmpdir(), "coalesce-link-"));
  try {
    mkdirSync(join(root, "docs"));
    upsertServer(db, { name: "n", panelUrl: "http://p", nodeId: null, uuid: "fake-server", credentialsRef: "r" });
    const s = createSession(db, "fake-server");
    const provider = { chat: async () => ({ role: "assistant", content: "ok" }) };
    await runSessionTurn(mkDeps(db, root, provider, s.id), "hello");
    const run = db.query("SELECT id FROM chat_runs WHERE session_id = ?").get(s.id) as { id: string };
    expect(run).toBeTruthy();
    const linked = db
      .query("SELECT role FROM chat_messages WHERE run_id = ? ORDER BY id")
      .all(run.id) as { role: string }[];
    expect(linked.map((m) => m.role)).toEqual(["user", "assistant"]);
    const unlinked = db
      .query("SELECT COUNT(*) AS n FROM chat_messages WHERE session_id = ? AND run_id IS NULL")
      .get(s.id) as { n: number };
    expect(unlinked.n).toBe(0); // every message of the turn is attributed
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("withSessionLock conflicts concurrently, releases on throw, ignores other sessions", async () => {
  const db = initDb(":memory:");
  try {
    await expect(withSessionLock("s", async () => { throw new Error("boom"); })).rejects.toThrow("boom");
    expect(isSessionBusy("s")).toBe(false); // a thrown action (snapshot/createRun) must not leak the lock
    let release!: () => void;
    const barrier = new Promise<void>((r) => { release = r; });
    const first = withSessionLock("s", () => barrier.then(() => "first" as const));
    const second = withSessionLock("s", async () => "second");
    await expect(second).rejects.toThrow(SessionBusyError);
    await expect(withSessionLock("other", async () => "ok")).resolves.toBe("ok"); // other sessions unaffected
    release();
    await expect(first).resolves.toBe("first");
    expect(isSessionBusy("s")).toBe(false);
  } finally {
    db.close();
  }
});

test("cli turn conflicts with an active native turn (409), nothing persisted", async () => {
  const db = initDb(":memory:");
  const root = mkdtempSync(join(tmpdir(), "coalesce-cli-busy-"));
  const server = startIpcServer(
    { panelUrl: "", serverUuid: "", ipcPort: 0, logLevel: "error", ipcToken: "", devNoAuth: true },
    { db, shutdown: () => {} }
  );
  try {
    mkdirSync(join(root, "docs"));
    upsertServer(db, { name: "n", panelUrl: "http://p", nodeId: null, uuid: "fake-server", credentialsRef: "r" });
    const s = createSession(db, "fake-server");
    setSetting(db, "agent.cli", "claude"); // CLI branch must take the same lock
    let release!: () => void;
    const barrier = new Promise<void>((r) => { release = r; });
    const provider = { chat: async () => { await barrier; return { role: "assistant", content: "reply" }; } };
    const turn = runSessionTurn(mkDeps(db, root, provider, s.id), "hold");
    const base = `http://localhost:${server.port}`;
    const busy = await fetch(`${base}/sessions/${s.id}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ content: "cli turn" }),
    });
    expect(busy.status).toBe(409);
    const persisted = db
      .query("SELECT COUNT(*) AS n FROM chat_messages WHERE content = ?")
      .get("cli turn") as { n: number };
    expect(persisted.n).toBe(0); // rejected before any write
    release();
    await turn;
    expect(isSessionBusy(s.id)).toBe(false);
  } finally {
    server.stop();
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});
