import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PteroAccessPoint, ServerProfile } from "@coalesce/shared";
import { initDb } from "../src/db";
import { loadConfig } from "../src/config";
import { startIpcServer } from "../src/ipc/server";
import { deleteSecret } from "../src/security/secrets";

const originalFetch = globalThis.fetch;
const prevDevNoAuth = process.env.COALESCE_DEV_NO_AUTH;

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (prevDevNoAuth === undefined) delete process.env.COALESCE_DEV_NO_AUTH;
  else process.env.COALESCE_DEV_NO_AUTH = prevDevNoAuth;
});

describe("access points update and refresh", () => {
  test("PATCH updates/clears appKeyRef and POST /refresh syncs client then admin servers", async () => {
    const dir = mkdtempSync(join(tmpdir(), "coalesce-ap-refresh-"));
    const slug = `test-${Date.now()}`;
    const clientRef = `ptero/${slug}/client`;
    const appRef = `ptero/${slug}/app`;
    process.env.COALESCE_DEV_NO_AUTH = "1";
    const db = initDb(join(dir, "test.db"));
    const config = loadConfig({ ...process.env, COALESCE_IPC_PORT: "19899" } as Record<string, string>);
    const server = startIpcServer(config, { db, shutdown: () => {} });
    const base = `http://127.0.0.1:${config.ipcPort}`;

    // Route only panel requests to mock; pass local IPC requests through to real fetch.
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.startsWith("https://panel.example.test")) {
        const path = new URL(url).pathname;
        if (path.includes("/application/")) {
          return new Response(
            JSON.stringify({
              data: [
                { attributes: { identifier: "vis-1", name: "Survival", node_id: 2 } },
                { attributes: { identifier: "adm-2", name: "Staff Proxy", node_id: 5 } },
              ],
            }),
            { status: 200 }
          );
        }
        return new Response(
          JSON.stringify({
            data: [{ attributes: { identifier: "vis-1", name: "Survival" } }],
          }),
          { status: 200 }
        );
      }
      return originalFetch(input, init);
    }) as unknown as typeof fetch;

    try {
      // Unknown ID returns 404 on both routes.
      expect(
        (await originalFetch(`${base}/access-points/999`, {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ appKeyRef: null }),
        })).status
      ).toBe(404);
      expect(
        (await originalFetch(`${base}/access-points/999/refresh`, { method: "POST" })).status
      ).toBe(404);

      // Store client key and create access point without app key.
      expect(
        (await originalFetch(`${base}/credentials`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ref: clientRef, secret: "ptlc_test_only" }),
        })).status
      ).toBe(201);

      const createRes = await originalFetch(`${base}/access-points`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "Test Panel",
          panelUrl: "https://panel.example.test",
          clientKeyRef: clientRef,
          appKeyRef: null,
        }),
      });
      expect(createRes.status).toBe(201);
      const { data: ap } = (await createRes.json()) as { data: PteroAccessPoint };

      // Client-only refresh imports only client-visible server.
      const r1 = await originalFetch(`${base}/access-points/${ap.id}/refresh`, { method: "POST" });
      expect(r1.status).toBe(200);
      const b1 = (await r1.json()) as { data: { imported: number; appKeyUsed: boolean; servers: { uuid: string }[] } };
      expect(b1.data.appKeyUsed).toBe(false);
      expect(b1.data.servers.map((s) => s.uuid)).toEqual(["vis-1"]);

      // Store admin app key, link via PATCH, and refresh -> imports both servers.
      expect(
        (await originalFetch(`${base}/credentials`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ref: appRef, secret: "ptla_test_only" }),
        })).status
      ).toBe(201);

      const patchRes = await originalFetch(`${base}/access-points/${ap.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ appKeyRef: appRef }),
      });
      expect(patchRes.status).toBe(200);
      const { data: updatedAp } = (await patchRes.json()) as { data: PteroAccessPoint };
      expect(updatedAp.appKeyRef).toBe(appRef);

      const r2 = await originalFetch(`${base}/access-points/${ap.id}/refresh`, { method: "POST" });
      expect(r2.status).toBe(200);
      const b2 = (await r2.json()) as { data: { imported: number; appKeyUsed: boolean; servers: { uuid: string }[] } };
      expect(b2.data.appKeyUsed).toBe(true);
      expect(b2.data.imported).toBe(2);
      expect(b2.data.servers.map((s) => s.uuid)).toEqual(["vis-1", "adm-2"]);

      const serversBody = (await (await originalFetch(`${base}/servers`)).json()) as { data: ServerProfile[] };
      expect(serversBody.data.map((s) => s.uuid).sort()).toEqual(["adm-2", "vis-1"]);

      // Clearing appKeyRef sets it back to null.
      const clearRes = await originalFetch(`${base}/access-points/${ap.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ appKeyRef: null }),
      });
      expect(clearRes.status).toBe(200);
      expect(((await clearRes.json()) as { data: PteroAccessPoint }).data.appKeyRef).toBeNull();
    } finally {
      await deleteSecret(clientRef).catch(() => {});
      await deleteSecret(appRef).catch(() => {});
      await server.stop(true);
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
