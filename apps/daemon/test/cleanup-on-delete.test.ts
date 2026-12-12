import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initDb } from "../src/db";
import { addAccessPoint, createSession, getServer, upsertServer } from "../src/db/queries";
import { loadConfig } from "../src/config";
import { startIpcServer } from "../src/ipc/server";
import { ensureChatDirectory, ensureWorkspace, removeChatDirectory, removeWorkspaceDirectory } from "../src/workspace";
import { INTERNAL_JWT_SECRET_TARGET } from "../src/security/credentials";
import { deleteSecret } from "../src/security/secrets";

const prevWorkspaces = process.env.COALESCE_WORKSPACES;
const prevAppData = process.env.APPDATA;
const prevDevNoAuth = process.env.COALESCE_DEV_NO_AUTH;
const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length) {
    await cleanups.pop()?.();
  }
  if (prevWorkspaces === undefined) delete process.env.COALESCE_WORKSPACES;
  else process.env.COALESCE_WORKSPACES = prevWorkspaces;
  if (prevAppData === undefined) delete process.env.APPDATA;
  else process.env.APPDATA = prevAppData;
  if (prevDevNoAuth === undefined) delete process.env.COALESCE_DEV_NO_AUTH;
  else process.env.COALESCE_DEV_NO_AUTH = prevDevNoAuth;
});

function setup(port: number) {
  const dir = mkdtempSync(join(tmpdir(), "coalesce-cleanup-"));
  const wsBase = join(dir, "workspaces");
  const appData = join(dir, "appdata");
  mkdirSync(wsBase, { recursive: true });
  mkdirSync(join(appData, "coalesce", "creds"), { recursive: true });
  process.env.COALESCE_WORKSPACES = wsBase;
  process.env.APPDATA = appData;
  process.env.COALESCE_DEV_NO_AUTH = "1";
  const db = initDb(join(dir, "test.db"));
  const config = loadConfig({ ...process.env, COALESCE_IPC_PORT: String(port) } as Record<string, string>);
  const server = startIpcServer(config, {
    db,
    shutdown: () => {},
    cli: {
      resolveRef: async () => null,
      deleteBackendSession: async () => {},
      backendSessionExists: async () => false,
      runCliAgent: async () => "",
    },
  });
  cleanups.push(async () => {
    await server.stop(true);
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, wsBase, appData, db, baseUrl: `http://127.0.0.1:${config.ipcPort}` };
}

function credFile(appData: string, target: string): string {
  return join(appData, "coalesce", "creds", `${target.replace(/[/\\]/g, "_")}.bin`);
}

describe("cleanup on delete", () => {
  test("DELETE /sessions removes only the deleted session chat folder on disk", async () => {
    const { db, baseUrl } = setup(19891);
    upsertServer(db, { name: "A", panelUrl: "https://p.example", uuid: "srv-a", credentialsRef: "ptero/a/client" });
    const s1 = createSession(db, "srv-a", "One");
    const s2 = createSession(db, "srv-a", "Two");
    const ws = ensureWorkspace(db, "srv-a");
    const d1 = ensureChatDirectory(ws, s1.id);
    const d2 = ensureChatDirectory(ws, s2.id);
    writeFileSync(join(ws.docsDir, "keep.md"), "keep me");

    const res = await fetch(`${baseUrl}/sessions`, {
      method: "DELETE",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ids: [s1.id] }),
    });
    expect(res.status).toBe(200);
    expect(existsSync(d1)).toBe(false);
    expect(existsSync(d2)).toBe(true);
    expect(existsSync(join(ws.docsDir, "keep.md"))).toBe(true);
  });

  test("DELETE /servers/:uuid purges workspace folder while leaving siblings intact", async () => {
    const { db, baseUrl } = setup(19892);
    // Share the credential ref so deleting srv-a leaves it in use (never touches macOS Keychain).
    upsertServer(db, { name: "A", panelUrl: "https://p.example", uuid: "srv-a", credentialsRef: "ptero/shared-ws/client" });
    upsertServer(db, { name: "B", panelUrl: "https://p.example", uuid: "srv-b", credentialsRef: "ptero/shared-ws/client" });
    const wsA = ensureWorkspace(db, "srv-a");
    const wsB = ensureWorkspace(db, "srv-b");

    const res = await fetch(`${baseUrl}/servers/srv-a`, { method: "DELETE" });
    expect(res.status).toBe(204);
    expect(getServer(db, "srv-a")).toBeNull();
    expect(existsSync(wsA.root)).toBe(false);
    expect(existsSync(wsB.root)).toBe(true);
  });

  test("removeWorkspaceDirectory and removeChatDirectory fail closed on path escapes", () => {
    const { dir, db } = setup(19893);
    const outside = join(dir, "outside-dir");
    mkdirSync(outside, { recursive: true });
    expect(() => removeWorkspaceDirectory(outside)).toThrow(/escapes workspaces root/);
    expect(existsSync(outside)).toBe(true);

    upsertServer(db, { name: "A", panelUrl: "https://p.example", uuid: "srv-a", credentialsRef: "ptero/a/client" });
    const ws = ensureWorkspace(db, "srv-a");
    expect(() => removeChatDirectory(ws, "../escape")).toThrow(/invalid conversation id/);
  });

  test.skipIf(process.platform !== "win32")(
    "DELETE /access-points/:id and DELETE /servers/:uuid purge unreferenced secrets and preserve shared refs",
    async () => {
      const { db, appData, baseUrl } = setup(19894);
      const sharedClientRef = "ptero/shared/client";
      const uniqueAppRef = "ptero/ap1/app";
      const uniqueClientRef = "ptero/ap2/client";

      writeFileSync(credFile(appData, sharedClientRef), "dummy-encrypted-1");
      writeFileSync(credFile(appData, uniqueAppRef), "dummy-encrypted-2");
      writeFileSync(credFile(appData, uniqueClientRef), "dummy-encrypted-3");

      // Server still references sharedClientRef.
      upsertServer(db, { name: "A", panelUrl: "https://p.example", uuid: "srv-a", credentialsRef: sharedClientRef });
      const ap1 = addAccessPoint(db, {
        name: "AP1",
        panelUrl: "https://p.example",
        clientKeyRef: sharedClientRef,
        appKeyRef: uniqueAppRef,
      });
      const ap2 = addAccessPoint(db, {
        name: "AP2",
        panelUrl: "https://p2.example",
        clientKeyRef: uniqueClientRef,
        appKeyRef: null,
      });

      const r1 = await fetch(`${baseUrl}/access-points/${ap1.id}`, { method: "DELETE" });
      expect(r1.status).toBe(204);
      expect(existsSync(credFile(appData, sharedClientRef))).toBe(true); // still used by srv-a
      expect(existsSync(credFile(appData, uniqueAppRef))).toBe(false); // unreferenced -> purged

      // Deleting the last server referencing sharedClientRef now purges it too.
      const rSrv = await fetch(`${baseUrl}/servers/srv-a`, { method: "DELETE" });
      expect(rSrv.status).toBe(204);
      expect(existsSync(credFile(appData, sharedClientRef))).toBe(false);

      const r2 = await fetch(`${baseUrl}/access-points/${ap2.id}`, { method: "DELETE" });
      expect(r2.status).toBe(204);
      expect(existsSync(credFile(appData, uniqueClientRef))).toBe(false); // unreferenced -> purged
    }
  );

  test("deleteSecret refuses the internal JWT signing key target", async () => {
    await expect(deleteSecret(INTERNAL_JWT_SECRET_TARGET)).rejects.toThrow(/invalid credential target/);
  });
});
