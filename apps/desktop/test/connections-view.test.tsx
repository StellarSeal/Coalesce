import { describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { ConnectionsView } from "../src/views/ConnectionsView";

describe("ConnectionsView", () => {
  test("renders access points, external harnesses, and MCP registrations with zero plaintext note", () => {
    const html = renderToStaticMarkup(
      <ConnectionsView
        onAddPanel={() => {}}
        initialAccessPoints={[
          {
            id: 1,
            name: "LuckyVN Panel",
            panelUrl: "https://panel.example.com",
            clientKeyRef: "ptero/1/client",
            appKeyRef: null,
            createdAt: "2026-12-12T12:00:00Z",
          },
          {
            id: 2,
            name: "Admin Panel",
            panelUrl: "https://admin.example.com",
            clientKeyRef: "ptero/2/client",
            appKeyRef: "ptero/2/app",
            createdAt: "2026-12-12T12:00:00Z",
          },
        ]}
        initialHarnesses={[
          {
            id: "goose",
            name: "Goose",
            transport: "acp",
            installed: true,
            verified: true,
            readiness: "ready",
            version: "1.0.0",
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
          },
        ]}
        initialMcpProviders={[
          {
            provider: "claude",
            configPath: "~/.claude.json",
            exists: true,
            registered: true,
          },
        ]}
      />
    );

    expect(html).toContain("LuckyVN Panel");
    expect(html).toContain("Client key only");
    expect(html).toContain("Admin key linked");
    expect(html).toContain("Refresh");
    expect(html).toContain("Update Keys");
    expect(html).toContain("Goose");
    expect(html).toContain("acp");
    expect(html).toContain("ready");
    expect(html).toContain("claude");
    expect(html).toContain("Registered");
    expect(html).toContain("Zero plaintext API keys");
  });

  test("Update Keys button opens inline password form with app-key removal option", async () => {
    const dom = new Window();
    Object.assign(globalThis, {
      window: dom,
      document: dom.document,
      navigator: dom.navigator,
      Event: dom.Event,
      HTMLElement: dom.HTMLElement,
      IS_REACT_ACT_ENVIRONMENT: true,
    });
    const container = document.createElement("div");
    const root = createRoot(container);

    try {
      await act(async () => {
        root.render(
          <ConnectionsView
            onAddPanel={() => {}}
            initialAccessPoints={[
              {
                id: 7,
                name: "Primary Panel",
                panelUrl: "https://panel.example.com",
                clientKeyRef: "ptero/panel/client",
                appKeyRef: "ptero/panel/app",
                createdAt: "2026-12-13T00:00:00Z",
              },
            ]}
            initialHarnesses={[]}
            initialMcpProviders={[]}
          />
        );
      });

      const updateBtn = Array.from(container.querySelectorAll("button")).find(
        (b) => b.textContent?.trim() === "Update Keys"
      )!;
      expect(updateBtn).toBeDefined();

      await act(async () => {
        updateBtn.click();
      });

      const pwInputs = container.querySelectorAll('input[type="password"]');
      expect(pwInputs).toHaveLength(2);
      expect(container.textContent).toContain("New Client API Key (ptlc_)");
      expect(container.textContent).toContain("New Application API Key (ptla_)");
      expect(container.textContent).toContain("Remove saved Application API key");
      expect(container.textContent).toContain("Save & Refresh");
      expect(container.textContent).toContain("Cancel");
    } finally {
      await act(async () => root.unmount());
    }
  });
});
