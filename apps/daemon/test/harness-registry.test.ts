import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HarnessInfo } from "@coalesce/shared";
import { AGENT_CLIS } from "../src/agent/detect";
import { initDb } from "../src/db";
import { loadConfig } from "../src/config";
import { startIpcServer } from "../src/ipc/server";
import { computeReadiness, getHarness, HarnessRegistry, listHarnesses } from "../src/harness/registry";
import type { HarnessAdapter } from "../src/harness/types";

const prevDevNoAuth = process.env.COALESCE_DEV_NO_AUTH;

afterEach(() => {
  if (prevDevNoAuth === undefined) delete process.env.COALESCE_DEV_NO_AUTH;
  else process.env.COALESCE_DEV_NO_AUTH = prevDevNoAuth;
});

describe("harness adapter registry", () => {
  test("computeReadiness covers ready, installed_unverified, missing, and misconfigured", () => {
    expect(computeReadiness({ installed: true, verified: true })).toBe("ready");
    expect(computeReadiness({ installed: true, verified: false })).toBe("installed_unverified");
    expect(computeReadiness({ installed: false, verified: true })).toBe("missing");
    expect(computeReadiness({ installed: true, verified: true, misconfigured: true })).toBe("misconfigured");
  });

  test("default registry covers every CLI in AGENT_CLIS with truthful capabilities", () => {
    const all = listHarnesses();
    expect(all.length).toBe(AGENT_CLIS.length);

    for (const def of AGENT_CLIS) {
      const adapter = getHarness(def.id);
      const isAcp = def.id === "goose" || def.id === "opencode" || def.id === "antigravity";
      const hasIsolation = isAcp || def.id === "claude" || def.id === "codex";
      expect(adapter).not.toBeNull();
      expect(adapter?.verified).toBe(def.verified);
      expect(adapter?.capabilities.acp).toBe(isAcp);
      expect(adapter?.capabilities.mcpIsolation).toBe(hasIsolation);
      expect(adapter?.capabilities.sessionResume).toBe(hasIsolation);
      expect(adapter?.capabilities.sessionDelete).toBe(isAcp);
      expect(adapter?.capabilities.modelListing).toBe(def.listModelsCmds.length > 0);
    }

    expect(getHarness("goose")?.transport).toBe("acp");
    expect(getHarness("opencode")?.transport).toBe("acp");
    expect(getHarness("antigravity")?.transport).toBe("acp");
    expect(getHarness("claude")?.transport).toBe("cli-stream");
  });

  test("custom HarnessRegistry supports ACP adapter override without mutating singleton", async () => {
    const reg = new HarnessRegistry();
    const fakeInfo: HarnessInfo = {
      id: "goose",
      name: "Goose ACP",
      transport: "acp",
      installed: true,
      verified: true,
      readiness: "ready",
      version: "1.56.0",
      path: "/usr/bin/goose",
      capabilities: {
        acp: true,
        streaming: true,
        sessionResume: true,
        sessionDelete: true,
        modelListing: true,
        permissionBridge: true,
        mcpIsolation: true,
      },
    };
    const acpAdapter: HarnessAdapter = {
      id: "goose",
      name: "Goose ACP",
      transport: "acp",
      verified: true,
      capabilities: fakeInfo.capabilities,
      probe: async () => fakeInfo,
    };
    reg.register(acpAdapter);

    expect(reg.get("goose")?.transport).toBe("acp");
    expect((await reg.probeAll())[0].capabilities.acp).toBe(true);
    // Singleton remains unaffected (default goose adapter has acp: true).
    expect(getHarness("goose")?.capabilities.acp).toBe(true);
    expect(getHarness("claude")?.capabilities.acp).toBe(false);
  });

  test("GET /harnesses returns HarnessInfo[] over IPC", async () => {
    const dir = mkdtempSync(join(tmpdir(), "coalesce-harness-ipc-"));
    process.env.COALESCE_DEV_NO_AUTH = "1";
    const db = initDb(join(dir, "test.db"));
    const config = loadConfig({ ...process.env, COALESCE_IPC_PORT: "19896" } as Record<string, string>);
    const server = startIpcServer(config, { db, shutdown: () => {} });
    try {
      const res = await fetch(`http://127.0.0.1:${config.ipcPort}/harnesses`);
      expect(res.status).toBe(200);
      const body = (await res.json()) as { data: HarnessInfo[] };
      expect(Array.isArray(body.data)).toBe(true);
      expect(body.data.length).toBe(AGENT_CLIS.length);
      for (const h of body.data) {
        expect(["ready", "installed_unverified", "missing", "misconfigured"]).toContain(h.readiness);
        if (!h.verified && h.installed) {
          expect(h.readiness).toBe("installed_unverified");
        }
        expect(h.capabilities.acp).toBe(h.id === "goose" || h.id === "opencode" || h.id === "antigravity");
      }
    } finally {
      await server.stop(true);
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
