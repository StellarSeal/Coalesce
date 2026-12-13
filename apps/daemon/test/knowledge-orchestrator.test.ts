import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { detectKnowledgeFetchIntent, type HarnessInfo } from "@coalesce/shared";
import { initDb } from "../src/db";
import { loadConfig } from "../src/config";
import { startIpcServer } from "../src/ipc/server";
import {
  classifyLowCostModel,
  getKnowledgeOrchestratorConfig,
  setKnowledgeOrchestratorConfig,
  suggestLowCostModels,
} from "../src/orchestrator/knowledge-router";

const prevDevNoAuth = process.env.COALESCE_DEV_NO_AUTH;

afterEach(() => {
  if (prevDevNoAuth === undefined) delete process.env.COALESCE_DEV_NO_AUTH;
  else process.env.COALESCE_DEV_NO_AUTH = prevDevNoAuth;
});

describe("knowledge-fetch orchestration", () => {
  test("detectKnowledgeFetchIntent detects explicit fetch/discovery prompts and ignores routine ops", () => {
    const broad = detectKnowledgeFetchIntent("Fetch knowledge bank for this server");
    expect(broad.detected).toBe(true);
    expect(broad.confidence).toBe("high");
    expect(broad.suggestedShards).toHaveLength(7);

    const targeted = detectKnowledgeFetchIntent("Run discovery swarm for plugins and economy");
    expect(targeted.detected).toBe(true);
    expect(targeted.suggestedShards).toEqual(["plugins", "economy"]);

    const catalog = detectKnowledgeFetchIntent("Catalog plugins and items");
    expect(catalog.detected).toBe(true);
    expect(catalog.confidence).toBe("medium");
    expect(catalog.suggestedShards).toEqual(["plugins", "items"]);

    for (const normal of [
      "restart server",
      "check latest.log",
      "why did TPS drop?",
      "edit server.properties",
      "ban player Steve",
    ]) {
      expect(detectKnowledgeFetchIntent(normal).detected).toBe(false);
    }
  });

  test("classifyLowCostModel and suggestLowCostModels rank low-cost models on ready harnesses first", () => {
    expect(classifyLowCostModel("gemini-2.5-flash-lite").tier).toBe("low-cost");
    expect(classifyLowCostModel("gpt-4o-mini").tier).toBe("low-cost");
    expect(classifyLowCostModel("claude-haiku-4-5").tier).toBe("low-cost");
    expect(classifyLowCostModel("claude-opus-4-6").tier).toBe("standard");

    const baseCaps = {
      acp: true,
      streaming: true,
      sessionResume: true,
      sessionDelete: true,
      modelListing: true,
      permissionBridge: true,
      mcpIsolation: true,
    };
    const harnesses: HarnessInfo[] = [
      {
        id: "antigravity",
        name: "Antigravity",
        transport: "acp",
        installed: true,
        verified: true,
        readiness: "ready",
        version: "1.5.30",
        path: "/bin/agy",
        capabilities: baseCaps,
      },
      {
        id: "crush",
        name: "Crush",
        transport: "cli-oneshot",
        installed: true,
        verified: false,
        readiness: "installed_unverified",
        version: "0.1",
        path: "/bin/crush",
        capabilities: baseCaps,
      },
    ];
    const ranked = suggestLowCostModels(harnesses, {
      antigravity: ["gemini-pro", "gemini-2.5-flash-lite", "gemini-2.5-flash"],
      crush: ["flash-lite-ignored"],
    });
    expect(ranked.map((r) => r.model)).toEqual([
      "gemini-2.5-flash-lite",
      "gemini-2.5-flash",
      "gemini-pro",
    ]);
    expect(ranked[0].tier).toBe("low-cost");
    expect(ranked[2].tier).toBe("standard");
  });

  test("get/setKnowledgeOrchestratorConfig persists settings cleanly", () => {
    const db = initDb(":memory:");
    try {
      expect(getKnowledgeOrchestratorConfig(db)).toEqual({
        harnessId: null,
        model: null,
        autoRoute: false,
      });
      const saved = setKnowledgeOrchestratorConfig(db, {
        harnessId: "opencode",
        model: "openai/gpt-4o-mini",
        autoRoute: true,
      });
      expect(saved).toEqual({
        harnessId: "opencode",
        model: "openai/gpt-4o-mini",
        autoRoute: true,
      });
      expect(getKnowledgeOrchestratorConfig(db)).toEqual(saved);
    } finally {
      db.close();
    }
  });

  test("IPC routes GET/PUT /orchestrator/knowledge-config and POST /orchestrator/detect-knowledge-fetch work", async () => {
    const dir = mkdtempSync(join(tmpdir(), "coalesce-kf-ipc-"));
    process.env.COALESCE_DEV_NO_AUTH = "1";
    const db = initDb(join(dir, "test.db"));
    const config = loadConfig({ ...process.env, COALESCE_IPC_PORT: "19897" } as Record<string, string>);
    const server = startIpcServer(config, { db, shutdown: () => {} });
    try {
      const base = `http://127.0.0.1:${config.ipcPort}`;

      const detectBefore = await fetch(`${base}/orchestrator/detect-knowledge-fetch`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: "Update knowledge base for economy and plugins" }),
      });
      expect(detectBefore.status).toBe(200);
      const beforeBody = (await detectBefore.json()) as {
        data: { detection: { detected: boolean; suggestedShards: string[] }; configured: boolean };
      };
      expect(beforeBody.data.detection.detected).toBe(true);
      expect(beforeBody.data.detection.suggestedShards).toEqual(["plugins", "economy"]);
      expect(beforeBody.data.configured).toBe(false);

      const putRes = await fetch(`${base}/orchestrator/knowledge-config`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ harnessId: "goose", model: "deepseek-chat", autoRoute: true }),
      });
      expect(putRes.status).toBe(200);

      const getRes = await fetch(`${base}/orchestrator/knowledge-config`);
      expect(getRes.status).toBe(200);
      const getBody = (await getRes.json()) as {
        data: {
          config: { harnessId: string; model: string; autoRoute: boolean };
          harnesses: HarnessInfo[];
          suggestions: unknown[];
        };
      };
      expect(getBody.data.config).toEqual({
        harnessId: "goose",
        model: "deepseek-chat",
        autoRoute: true,
      });
      expect(Array.isArray(getBody.data.harnesses)).toBe(true);
      expect(Array.isArray(getBody.data.suggestions)).toBe(true);
    } finally {
      await server.stop(true);
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);
});
