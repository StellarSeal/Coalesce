import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { AppShell } from "../src/components/AppShell";
import { NAV_ITEMS, viewForAltDigit } from "../src/lib/navigation";

describe("8-view responsive Obsidian shell", () => {
  test("defines all 8 views and Alt+1..8 shortcuts", () => {
    expect(NAV_ITEMS.map((i) => i.id)).toEqual([
      "overview",
      "agent",
      "tasks",
      "knowledge",
      "files",
      "console",
      "activity",
      "connections",
    ]);
    expect(viewForAltDigit("1")).toBe("overview");
    expect(viewForAltDigit("2")).toBe("agent");
    expect(viewForAltDigit("8")).toBe("connections");
    expect(viewForAltDigit("9")).toBeNull();
  });

  test("renders skip link, aria-current, server switcher, and approval status bar", () => {
    const html = renderToStaticMarkup(
      <AppShell
        activeView="knowledge"
        onSelectView={() => {}}
        servers={[
          {
            id: 1,
            name: "SkyBlock",
            panelUrl: "https://panel.example.com",
            uuid: "srv-1",
            credentialsRef: "cred-1",
            nodeId: 1,
            environment: "production",
          },
        ]}
        activeServer={{
          id: 1,
          name: "SkyBlock",
          panelUrl: "https://panel.example.com",
          uuid: "srv-1",
          credentialsRef: "cred-1",
          nodeId: 1,
          environment: "production",
        }}
        onSelectServer={() => {}}
        daemonOnline={true}
        runningCount={2}
        pendingApprovalCount={1}
      >
        <div>View Content</div>
      </AppShell>
    );

    expect(html).toContain('href="#main-content"');
    expect(html).toContain('aria-label="Primary navigation"');
    expect(html).toContain('aria-current="page"');
    expect(html).toContain("SkyBlock");
    expect(html).toContain("production");
    expect(html).toContain("2 running");
    expect(html).toContain("1 approval");
    expect(html).toContain("View Content");
  });
});
