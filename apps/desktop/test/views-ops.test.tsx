import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { KnowledgeView } from "../src/views/KnowledgeView";
import { FilesSftpView } from "../src/views/FilesSftpView";
import { TasksView } from "../src/views/TasksView";

const srv = {
  id: 1,
  name: "SkyBlock",
  panelUrl: "https://panel.example.com",
  uuid: "srv-1",
  credentialsRef: "cred-1",
  nodeId: 1,
  environment: "production" as const,
};

describe("operations views (Knowledge, Files/SFTP, Tasks)", () => {
  test("KnowledgeView renders docs, status tabs, and swarm action", () => {
    const html = renderToStaticMarkup(
      <KnowledgeView
        server={srv}
        initialDocs={[
          {
            id: "doc-1",
            serverUuid: "srv-1",
            serverId: "srv-1",
            path: "docs/plugins.md",
            title: "Plugin Inventory",
            format: "markdown",
            scope: "plugins",
            classification: "operator_internal",
            status: "candidate",
            contentHash: "abc",
            contentRedacted: "- [observed] Paper 1.21.4",
            sourceRef: null,
            sourcePath: null,
            createdBy: "swarm",
            createdAt: "2026-12-12T12:00:00Z",
            updatedAt: "2026-12-12T12:00:00Z",
            reviewedAt: null,
          },
        ]}
      />
    );
    expect(html).toContain("Plugin Inventory");
    expect(html).toContain("Run Discovery Swarm");
    expect(html).toContain("Mark Reviewed");
  });

  test("FilesSftpView defaults read-only mode ON and lists pinned known hosts", () => {
    const html = renderToStaticMarkup(
      <FilesSftpView
        server={srv}
        initialConfig={null}
        initialHosts={[
          {
            host: "sftp.example.com",
            port: 2022,
            algorithm: "ssh-ed25519",
            fingerprint: "SHA256:abc123",
            pinnedAt: "2026-12-12T12:00:00Z",
          },
        ]}
      />
    );
    expect(html).toContain("Read-only mode");
    expect(html).toContain("checked");
    expect(html).toContain("sftp.example.com:2022");
    expect(html).toContain("SHA256:abc123");
  });

  test("TasksView renders scheduled tasks and orchestrator jobs", () => {
    const html = renderToStaticMarkup(
      <TasksView
        server={srv}
        initialTasks={[
          {
            id: "t-1",
            serverUuid: "srv-1",
            name: "TPS Audit",
            intervalSeconds: 300,
            mode: "desktop_only",
            enabled: true,
            mutating: false,
            harnessId: null,
            prompt: "Check TPS",
            leaseOwner: null,
            leaseUntil: null,
            nextRunAt: "2026-12-12T12:05:00Z",
            lastRunAt: null,
            lastStatus: null,
            lastError: null,
            retryCount: 0,
            maxRetries: 2,
            createdAt: "2026-12-12T12:00:00Z",
            updatedAt: "2026-12-12T12:00:00Z",
          },
        ]}
        initialJobs={[
          {
            id: "j-1",
            serverUuid: "srv-1",
            serverId: "srv-1",
            title: "Discovery swarm",
            status: "running",
            mutating: false,
            createdBy: "swarm",
            createdAt: "2026-12-12T12:00:00Z",
            updatedAt: "2026-12-12T12:00:00Z",
            startedAt: "2026-12-12T12:00:00Z",
            finishedAt: null,
          },
        ]}
      />
    );
    expect(html).toContain("TPS Audit");
    expect(html).toContain("desktop_only");
    expect(html).toContain("Discovery swarm");
    expect(html).toContain("Cancel");
  });
});
