import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initDb } from "../src/db";
import { upsertServer, createSession, setAgentLink, getSession, listSessions, getSetting } from "../src/db/queries";
import { startIpcServer } from "../src/ipc/server";

describe("agent session binding and native selection", () => {
  test("listSessions and getSession expose agentCli and agentModel", () => {
    const dir = mkdtempSync(join(tmpdir(), "coalesce-bind-"));
    const db = initDb(join(dir, "test.db"));
    try {
      upsertServer(db, {
        name: "Test",
        panelUrl: "https://panel.example.test",
        nodeId: 1,
        uuid: "a1b2c3d4",
        credentialsRef: "ptero/test/client",
      });
      const s = createSession(db, "a1b2c3d4", "Bound");
      expect(getSession(db, s.id)?.agentCli).toBeNull();
      expect(getSession(db, s.id)?.agentModel).toBeNull();

      setAgentLink(db, s.id, "goose", "coalesce-ref", "deepseek-chat");
      expect(getSession(db, s.id)?.agentCli).toBe("goose");
      expect(getSession(db, s.id)?.agentModel).toBe("deepseek-chat");
      expect(listSessions(db, "a1b2c3d4")[0].agentCli).toBe("goose");
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("POST /agents/select accepts null to switch back to Native mode", async () => {
    const dir = mkdtempSync(join(tmpdir(), "coalesce-select-"));
    const db = initDb(join(dir, "test.db"));
    const srv = startIpcServer(
      { ipcPort: 19881, ipcToken: "tok", devNoAuth: false, dbPath: join(dir, "test.db") } as never,
      { db, shutdown: () => {} }
    );
    try {
      const auth = { "content-type": "application/json", authorization: "Bearer tok" };
      const r1 = await fetch(`http://127.0.0.1:${srv.port}/agents/select`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ id: "goose", model: "m1" }),
      });
      expect(r1.status).toBe(201);
      expect(getSetting(db, "agent.cli")).toBe("goose");

      const r2 = await fetch(`http://127.0.0.1:${srv.port}/agents/select`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ id: null }),
      });
      expect(r2.status).toBe(201);

      const cur = (await (
        await fetch(`http://127.0.0.1:${srv.port}/agents/current`, { headers: auth })
      ).json()) as { data: { id: string | null; model: string | null } };
      expect(cur.data.id).toBeNull();
      expect(cur.data.model).toBeNull();
    } finally {
      srv.stop();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
