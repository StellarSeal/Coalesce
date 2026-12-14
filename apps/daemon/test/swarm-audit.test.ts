import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initDb } from "../src/db";
import { upsertServer } from "../src/db/queries";
import { listKnowledgeClaims, searchKnowledge, upsertKnowledgeDocument } from "../src/knowledge/bank";
import { ensureKnowledgeLayout } from "../src/knowledge/layout";
import { readOpsLog } from "../src/knowledge/lifecycle";
import { approveSwarmBatch, auditSwarmCandidates, rejectSwarmBatch } from "../src/swarm/audit";

describe("swarm evidence audit and human review gate", () => {
  test("blocks too-short candidates, warns on duplicates/missing claims, promotes cleanly with ops-log, and rejects cleanly", () => {
    const ws = mkdtempSync(join(tmpdir(), "coalesce-saudit-"));
    const db = initDb(":memory:");
    try {
      upsertServer(db, {
        name: "Alpha",
        panelUrl: "https://panel.example.com",
        uuid: "srv-alpha",
        credentialsRef: "cred-alpha",
      });

      const good = upsertKnowledgeDocument(db, {
        serverUuid: "srv-alpha",
        path: "candidates/swarm/plugins.md",
        title: "Plugins",
        format: "markdown",
        scope: "plugins",
        status: "candidate",
        sourceRef: "swarm:job-1",
        createdBy: "swarm",
        content: "- [observed] Runs Paper 1.21.4 with LuckPerms 5.4 and Vault.",
      });
      const dup = upsertKnowledgeDocument(db, {
        serverUuid: "srv-alpha",
        path: "candidates/swarm/plugins-dup.md",
        title: "Plugins Duplicate",
        format: "markdown",
        scope: "plugins",
        status: "candidate",
        sourceRef: "swarm:job-1",
        createdBy: "swarm",
        content: "- [observed] Runs Paper 1.21.4 with LuckPerms 5.4 and Vault.",
      });
      const tiny = upsertKnowledgeDocument(db, {
        serverUuid: "srv-alpha",
        path: "candidates/swarm/empty.md",
        title: "Tiny",
        format: "markdown",
        scope: "notes",
        status: "candidate",
        sourceRef: "swarm:job-1",
        createdBy: "swarm",
        content: "short",
      });

      // Full batch audit flags tiny blocker + duplicate warning
      const fullAudit = auditSwarmCandidates(db, "srv-alpha", { sourceRef: "swarm:job-1" });
      expect(fullAudit.passed).toBe(false);
      expect(fullAudit.docCount).toBe(3);
      expect(fullAudit.blockers.some((b) => b.includes("empty.md"))).toBe(true);
      expect(fullAudit.duplicatePaths).toHaveLength(1);

      // Promotion of blocked doc refuses without force
      expect(() =>
        approveSwarmBatch(db, "srv-alpha", [tiny.id], { workspacePath: ws, publish: true })
      ).toThrow("blocked");

      // Approving good doc publishes, writes ops-log, and verifies [observed] claims
      const approved = approveSwarmBatch(db, "srv-alpha", [good.id], {
        workspacePath: ws,
        actor: "admin",
        publish: true,
        verifyObservedClaims: true,
      });
      expect(approved.promoted).toHaveLength(1);
      expect(approved.promoted[0].status).toBe("published");
      expect(approved.verifiedClaims).toBe(1);
      expect(searchKnowledge(db, "srv-alpha", "LuckPerms")).toHaveLength(1);

      const rawOpsLog = readFileSync(ensureKnowledgeLayout(ws).opsLogPath, "utf8");
      expect(rawOpsLog.startsWith("enc:v1:")).toBe(true);
      const opsLog = readOpsLog(ws);
      expect(opsLog).toContain("knowledge.publish");
      expect(opsLog).toContain("candidates/swarm/plugins.md");

      // Rejecting duplicate/tiny archives docs and rejects pending claims
      const rejected = rejectSwarmBatch(db, "srv-alpha", [dup.id, tiny.id]);
      expect(rejected.archivedDocIds).toHaveLength(2);
      expect(rejected.rejectedClaims).toBe(1);
      expect(listKnowledgeClaims(db, "srv-alpha", dup.id)[0].status).toBe("rejected");
    } finally {
      db.close();
      rmSync(ws, { recursive: true, force: true });
    }
  });
});
