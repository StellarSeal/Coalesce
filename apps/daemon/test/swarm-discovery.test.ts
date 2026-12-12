import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initDb } from "../src/db";
import { upsertServer } from "../src/db/queries";
import { getKnowledgeDocument, listKnowledgeDocuments, searchKnowledge } from "../src/knowledge/bank";
import { getJob } from "../src/orchestrator/jobs";
import { runDiscoverySwarm } from "../src/swarm/discovery";

describe("scoped read-only server discovery swarm", () => {
  test("creates candidate-only docs, redacts secrets, tracks orchestrator job, and handles partial failures", async () => {
    const ws = mkdtempSync(join(tmpdir(), "coalesce-swarm-"));
    const db = initDb(":memory:");
    try {
      upsertServer(db, {
        name: "Alpha",
        panelUrl: "https://panel.example.com",
        uuid: "srv-alpha",
        credentialsRef: "cred-alpha",
      });

      const report = await runDiscoverySwarm(db, {
        serverUuid: "srv-alpha",
        workspacePath: ws,
        shards: ["overview", "plugins", "economy"],
        budget: { maxConcurrency: 2 },
        runner: async (shard) => {
          if (shard.id === "economy") throw new Error("economy shard timed out");
          if (shard.id === "plugins") {
            return {
              title: "Installed Plugins",
              content: "- [observed] LuckPerms 5.4 and Vault\n- api_key=sk-secret9999999999999999",
            };
          }
          return {
            title: "Server Overview",
            content: "- [observed] Paper 1.21.4 survival node with player:Steve",
          };
        },
      });

      expect(report.status).toBe("partial");
      expect(report.createdDocIds).toHaveLength(2);
      expect(report.sourceRef).toBe(`swarm:${report.jobId}`);

      const job = getJob(db, report.jobId);
      expect(job?.status).toBe("succeeded");
      expect(job?.mutating).toBe(false);
      expect(job?.createdBy).toBe("swarm");
      expect(job?.steps?.filter((s) => s.status === "succeeded")).toHaveLength(2);
      expect(job?.steps?.filter((s) => s.status === "failed")).toHaveLength(1);

      // Every created doc MUST be candidate-only (never self-published)
      const docs = listKnowledgeDocuments(db, "srv-alpha");
      expect(docs).toHaveLength(2);
      expect(docs.every((d) => d.status === "candidate")).toBe(true);
      expect(searchKnowledge(db, "srv-alpha", "LuckPerms")).toHaveLength(0);
      expect(searchKnowledge(db, "srv-alpha", "LuckPerms", { includeCandidates: true })).toHaveLength(1);

      const pluginsDoc = getKnowledgeDocument(db, "srv-alpha", "candidates/swarm/plugins.md");
      expect(pluginsDoc?.contentRedacted).not.toContain("sk-secret9999999999999999");

      const overviewDoc = getKnowledgeDocument(db, "srv-alpha", "candidates/swarm/overview.md");
      expect(overviewDoc?.contentRedacted).not.toContain("Steve");
    } finally {
      db.close();
      rmSync(ws, { recursive: true, force: true });
    }
  });
});
