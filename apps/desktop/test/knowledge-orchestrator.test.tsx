import { afterEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import type { KnowledgeOrchestratorConfig, KnowledgeOrchestratorStatus } from "@coalesce/shared";
import { KnowledgeFetchModal } from "../src/components/KnowledgeFetchModal";

const window = new Window();
Object.assign(globalThis, { window, document: window.document, navigator: window.navigator, IS_REACT_ACT_ENVIRONMENT: true });

const container = document.createElement("div");
document.body.appendChild(container);
const root = createRoot(container);
afterEach(async () => {
  await act(async () => root.unmount());
});

const status: KnowledgeOrchestratorStatus = {
  config: { harnessId: null, model: null, autoRoute: false },
  harnesses: [
    {
      id: "antigravity",
      name: "Antigravity",
      transport: "acp",
      installed: true,
      verified: true,
      readiness: "ready",
      version: "1.5.30",
      path: "/bin/agy",
      capabilities: {
        acp: true,
        streaming: true,
        sessionResume: true,
        sessionDelete: true,
        modelListing: true,
        permissionBridge: true,
        mcpIsolation: true,
      },
    },
  ],
  modelsByHarness: {
    antigravity: ["gemini-2.5-flash-lite", "gemini-2.5-pro"],
  },
  suggestions: [
    {
      harnessId: "antigravity",
      harnessName: "Antigravity",
      model: "gemini-2.5-flash-lite",
      tier: "low-cost",
      reason: "Ultra-low-cost flash-lite tier",
    },
    {
      harnessId: "antigravity",
      harnessName: "Antigravity",
      model: "gemini-2.5-pro",
      tier: "standard",
      reason: "Standard model tier",
    },
  ],
};

test("KnowledgeFetchModal recommends low-cost models, saves config, and supports Continue in Current Chat", async () => {
  let savedCfg: KnowledgeOrchestratorConfig | undefined;
  let savedShards: string[] = [];
  let continued = false;

  await act(async () => {
    root.render(
      <KnowledgeFetchModal
        serverName="SkyBlock"
        reason="Detected knowledge bank fetch request"
        promptText="Fetch knowledge bank for plugins and economy"
        detectedShards={["plugins", "economy"]}
        status={status}
        onSaveAndRun={(cfg, shards) => {
          savedCfg = cfg;
          savedShards = shards;
        }}
        onSendInChat={() => {
          continued = true;
        }}
        onCancel={() => {}}
      />
    );
  });

  expect(container.textContent).toContain("Recommended Low-Cost Models");
  expect(container.textContent).toContain("gemini-2.5-flash-lite");
  expect(container.textContent).toContain("low-cost");

  const buttons = Array.from(container.querySelectorAll("button"));
  const runBtn = buttons.find((b) => b.textContent?.includes("Save & Run Knowledge Fetch"))!;
  await act(async () => {
    runBtn.click();
  });
  expect(savedCfg as KnowledgeOrchestratorConfig | undefined).toEqual({
    harnessId: "antigravity",
    model: "gemini-2.5-flash-lite",
    autoRoute: false,
  });
  expect(savedShards).toEqual(["plugins", "economy"]);

  const chatBtn = buttons.find((b) => b.textContent?.includes("Continue in Current Chat"))!;
  await act(async () => {
    chatBtn.click();
  });
  expect(continued).toBe(true);
});
