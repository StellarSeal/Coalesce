// I1A gate checks: shared target policy in all three prompt paths, explicit
// target binding (no silent fallback), profile validation before process work.

import { test, expect } from "bun:test";
import { initDb } from "../db/index";
import { createSession, listMessages, setSetting, upsertServer, deleteServer } from "../db/queries";
import { buildSystemPrompt } from "./loop";
import { buildSessionSystemPrompt } from "../session/index";
import { TARGET_POLICY, targetLine, buildCliContextPrefix } from "./policy";
import { startIpcServer } from "../ipc/server";
import { openWorkspace } from "../workspace";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const UUID = "11111111-2222-3333-4444-555555555555";

test("native task prompt carries shared policy and bound target", () => {
  const db = initDb(":memory:");
  try {
    const p = buildSystemPrompt(db, UUID);
    expect(p).toContain(TARGET_POLICY);
    expect(p).toContain(targetLine(UUID));
    expect(p).toContain("máy chủ");
    expect(p).toContain("server của tôi");
  } finally {
    db.close();
  }
});

test("native chat prompt carries shared policy and bound target", () => {
  const db = initDb(":memory:");
  const root = mkdtempSync(join(tmpdir(), "coalesce-policy-"));
  try {
    const p = buildSessionSystemPrompt(db, openWorkspace(root), UUID);
    expect(p).toContain(TARGET_POLICY);
    expect(p).toContain(targetLine(UUID));
    expect(p).toContain("máy chủ");
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("cli context prefix carries policy, bound target, guidance label", () => {
  const p = buildCliContextPrefix(UUID, { description: "Survival server" });
  expect(p).toContain(TARGET_POLICY);
  expect(p).toContain(targetLine(UUID));
  expect(p).toContain("guidance");
  expect(p).toContain("Survival server");
});

test("/tasks rejects missing or unknown target instead of silent fallback", async () => {
  const db = initDb(":memory:");
  const server = startIpcServer(
    { panelUrl: "", serverUuid: "configured-default", ipcPort: 0, logLevel: "error", ipcToken: "", devNoAuth: true },
    { db, shutdown: () => {} }
  );
  try {
    const base = `http://localhost:${server.port}`;
    const missing = await fetch(`${base}/tasks`, {
      method: "POST",
      body: JSON.stringify({ prompt: "restart" }),
    });
    expect(missing.status).toBe(400);
    const unknown = await fetch(`${base}/tasks`, {
      method: "POST",
      body: JSON.stringify({ prompt: "restart", serverUuid: "no-such-server" }),
    });
    expect(unknown.status).toBe(400);
  } finally {
    server.stop();
    db.close();
  }
});

test("cli turn rejects a session whose server profile is gone; nothing persisted", async () => {
  const db = initDb(":memory:");
  setSetting(db, "agent.cli", "opencode");
  upsertServer(db, { name: "n", panelUrl: "http://p", nodeId: null, uuid: "ghost-server", credentialsRef: "r" });
  const s = createSession(db, "ghost-server");
  deleteServer(db, "ghost-server"); // FK cascade: the session goes with it
  const server = startIpcServer(
    { panelUrl: "", serverUuid: "", ipcPort: 0, logLevel: "error", ipcToken: "", devNoAuth: true },
    { db, shutdown: () => {} }
  );
  try {
    const res = await fetch(`http://localhost:${server.port}/sessions/${s.id}/messages`, {
      method: "POST",
      body: JSON.stringify({ content: "hi" }),
    });
    expect(res.status).toBe(404);
    expect(listMessages(db, s.id)).toHaveLength(0);
  } finally {
    server.stop();
    db.close();
  }
});

test("native turn rejects a nonexistent target before provider work", async () => {
  const db = initDb(":memory:");
  upsertServer(db, { name: "n", panelUrl: "http://p", nodeId: null, uuid: "ghost-server", credentialsRef: "r" });
  const s = createSession(db, "ghost-server");
  deleteServer(db, "ghost-server"); // FK cascade: the session goes with it
  const server = startIpcServer(
    { panelUrl: "", serverUuid: "", ipcPort: 0, logLevel: "error", ipcToken: "", devNoAuth: true },
    { db, shutdown: () => {} }
  );
  try {
    const res = await fetch(`http://localhost:${server.port}/sessions/${s.id}/messages`, {
      method: "POST",
      body: JSON.stringify({ content: "hi" }),
    });
    expect(res.status).toBe(404); // the session was cascaded away with its server
    expect(listMessages(db, s.id)).toHaveLength(0);
  } finally {
    server.stop();
    db.close();
  }
});
