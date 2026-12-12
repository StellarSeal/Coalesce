import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { OverviewView } from "../src/views/OverviewView";
import { ConsoleView } from "../src/views/ConsoleView";
import { ActivityView } from "../src/views/ActivityView";

describe("core Obsidian operational views", () => {
  test("OverviewView renders server identity and empty state cleanly", () => {
    const emptyHtml = renderToStaticMarkup(
      <OverviewView server={null} daemonOnline={false} setupDone={false} onNavigate={() => {}} />
    );
    expect(emptyHtml).toContain("No server selected");

    const html = renderToStaticMarkup(
      <OverviewView
        server={{
          id: 1,
          name: "SkyBlock",
          panelUrl: "https://panel.example.com",
          uuid: "srv-1",
          serverId: "canon-1",
          credentialsRef: "cred-1",
          nodeId: 1,
          environment: "production",
        }}
        daemonOnline={true}
        setupDone={true}
        onNavigate={() => {}}
      />
    );
    expect(html).toContain("SkyBlock");
    expect(html).toContain("canon-1");
    expect(html).toContain("Online");
    expect(html).toContain("Open Agent");
  });

  test("ConsoleView renders log lines and empty state", () => {
    const empty = renderToStaticMarkup(<ConsoleView logs={[]} daemonOnline={false} onClear={() => {}} />);
    expect(empty).toContain("No console lines captured yet.");

    const html = renderToStaticMarkup(
      <ConsoleView logs={["[INFO] Server started", "[WARN] High tick time"]} daemonOnline={true} onClear={() => {}} />
    );
    expect(html).toContain("[INFO] Server started");
    expect(html).toContain("Streaming");
  });

  test("ActivityView renders audit events with outcome pills", () => {
    const html = renderToStaticMarkup(
      <ActivityView
        server={null}
        initialEvents={[
          {
            id: 1,
            serverUuid: "srv-1",
            serverId: "canon-1",
            sessionId: null,
            runId: "r-1",
            capabilityId: "files.write",
            toolName: "file_write",
            eventType: "approval",
            outcome: "approved",
            detail: "approved by operator",
            createdAt: "2026-12-12T12:00:00Z",
          },
        ]}
      />
    );
    expect(html).toContain("files.write");
    expect(html).toContain("approved");
    expect(html).toContain("status-pill--success");
  });
});
