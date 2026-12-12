import { describe, expect, test } from "bun:test";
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
    expect(html).toContain("Goose");
    expect(html).toContain("acp");
    expect(html).toContain("ready");
    expect(html).toContain("claude");
    expect(html).toContain("Registered");
    expect(html).toContain("Zero plaintext API keys");
  });
});
