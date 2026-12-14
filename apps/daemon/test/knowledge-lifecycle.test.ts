import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config";
import { initDb } from "../src/db";
import { ensureWorkspace, upsertServer } from "../src/db/queries";
import { startIpcServer } from "../src/ipc/server";
import { listKnowledgeClaims, searchKnowledge, upsertKnowledgeDocument } from "../src/knowledge/bank";
import {
  appendOpsLog,
  deleteKnowledgeDocument,
  readOpsLog,
  reviewKnowledgeClaim,
  transitionKnowledgeStatus,
} from "../src/knowledge/lifecycle";
import { ensureKnowledgeLayout } from "../src/knowledge/layout";
import { isEncryptedEnvelope } from "../src/security/envelope";

describe("knowledge bank lifecycle, ops-log, and IPC routes", () => {
  test("enforces candidate -> reviewed -> published transitions and writes ops-log", () => {
    const dir = mkdtempSync(join(tmpdir(), "coalesce-klife-"));
    const db = initDb(":memory:");
    try {
      upsertServer(db, {
        name: "Alpha",
        panelUrl: "https://panel.example.com",
        uuid: "srv-alpha",
        credentialsRef: "cred-alpha",
      });
      const doc = upsertKnowledgeDocument(db, {
        serverUuid: "srv-alpha",
        path: "candidates/raids.md",
        title: "Raid Schedule",
        format: "markdown",
        scope: "raids",
        createdBy: "swarm",
        content: "- [observed] Boss spawns every 4 hours on Arena",
      });

      // Direct candidate -> published must fail
      expect(() =>
        transitionKnowledgeStatus(db, "srv-alpha", doc.id, "published", { workspacePath: dir })
      ).toThrow();

      // Valid path: candidate -> reviewed -> published
      const reviewed = transitionKnowledgeStatus(db, "srv-alpha", doc.id, "reviewed");
      expect(reviewed.status).toBe("reviewed");
      expect(reviewed.reviewedAt).toBeTruthy();

      const published = transitionKnowledgeStatus(db, "srv-alpha", doc.id, "published", {
        workspacePath: dir,
        actor: "admin",
      });
      expect(published.status).toBe("published");
      expect(searchKnowledge(db, "srv-alpha", "Arena")).toHaveLength(1);

      const layout = ensureKnowledgeLayout(dir);
      const rawOpsLog = readFileSync(layout.opsLogPath, "utf8");
      expect(isEncryptedEnvelope(rawOpsLog)).toBe(true);
      expect(rawOpsLog).not.toContain("knowledge.publish");
      const opsLog = readOpsLog(dir);
      expect(opsLog).toContain("knowledge.publish");
      expect(opsLog).toContain("candidates/raids.md");

      // Redacts secrets in ops-log
      appendOpsLog(dir, {
        action: "config.update",
        summary: "Updated webhook token=sk-secret1234567890abcdef",
      });
      const updatedRawOpsLog = readFileSync(layout.opsLogPath, "utf8");
      expect(isEncryptedEnvelope(updatedRawOpsLog)).toBe(true);
      const updatedOpsLog = readOpsLog(dir);
      expect(updatedOpsLog).not.toContain("sk-secret1234567890abcdef");
      expect(updatedOpsLog).toContain("[redacted]");

      // Claim review
      const claims = listKnowledgeClaims(db, "srv-alpha", doc.id);
      expect(claims).toHaveLength(1);
      const verified = reviewKnowledgeClaim(db, "srv-alpha", claims[0].id, "verified");
      expect(verified?.status).toBe("verified");
      expect(verified?.reviewedAt).toBeTruthy();

      // Delete cascades claims and FTS
      expect(deleteKnowledgeDocument(db, "srv-alpha", doc.id)).toBe(true);
      expect(listKnowledgeClaims(db, "srv-alpha", doc.id)).toHaveLength(0);
      expect(searchKnowledge(db, "srv-alpha", "Arena")).toHaveLength(0);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("IPC knowledge routes support create, search, status promotion, claim review, ops-log, and delete", async () => {
    const dir = mkdtempSync(join(tmpdir(), "coalesce-kipc-"));
    const db = initDb(":memory:");
    upsertServer(db, {
      name: "Alpha",
      panelUrl: "https://panel.example.com",
      uuid: "srv-alpha",
      credentialsRef: "cred-alpha",
    });
    ensureWorkspace(db, "srv-alpha", dir);
    const prevNoAuth = process.env.COALESCE_DEV_NO_AUTH;
    process.env.COALESCE_DEV_NO_AUTH = "1";
    const config = loadConfig({ ...process.env, COALESCE_IPC_PORT: "19899" } as Record<string, string>);
    const server = startIpcServer(config, { db, shutdown: () => {} });
    const base = `http://127.0.0.1:${config.ipcPort}`;
    try {
      const createRes = await fetch(`${base}/servers/srv-alpha/knowledge`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          path: "candidates/economy.md",
          title: "Economy Notes",
          scope: "economy",
          content: "- [observed] Shop tax is 3 percent",
        }),
      });
      expect(createRes.status).toBe(201);
      const { data: created } = (await createRes.json()) as { data: { id: string; status: string } };
      expect(created.status).toBe("candidate");

      // Not searchable by default until promoted
      const s0 = await (await fetch(`${base}/servers/srv-alpha/knowledge/search?q=Shop`)).json() as {
        data: unknown[];
      };
      expect(s0.data).toHaveLength(0);

      // Direct publish -> 409
      const badPromo = await fetch(`${base}/servers/srv-alpha/knowledge/${created.id}/status`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ status: "published" }),
      });
      expect(badPromo.status).toBe(409);

      // candidate -> reviewed -> published
      expect(
        (
          await fetch(`${base}/servers/srv-alpha/knowledge/${created.id}/status`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ status: "reviewed" }),
          })
        ).status
      ).toBe(200);
      expect(
        (
          await fetch(`${base}/servers/srv-alpha/knowledge/${created.id}/status`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ status: "published" }),
          })
        ).status
      ).toBe(200);

      const s1 = await (await fetch(`${base}/servers/srv-alpha/knowledge/search?q=Shop`)).json() as {
        data: unknown[];
      };
      expect(s1.data).toHaveLength(1);

      const claims = await (
        await fetch(`${base}/servers/srv-alpha/knowledge/claims?docId=${created.id}`)
      ).json() as { data: { id: number }[] };
      expect(claims.data).toHaveLength(1);

      const revClaim = await fetch(`${base}/servers/srv-alpha/knowledge/claims/${claims.data[0].id}/review`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ status: "verified" }),
      });
      expect(revClaim.status).toBe(200);

      const opsRes = await fetch(`${base}/servers/srv-alpha/knowledge/ops-log`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "test.note", summary: "Manual note" }),
      });
      expect(opsRes.status).toBe(201);

      const delRes = await fetch(`${base}/servers/srv-alpha/knowledge/${created.id}`, { method: "DELETE" });
      expect(delRes.status).toBe(204);
    } finally {
      await server.stop(true);
      if (prevNoAuth === undefined) delete process.env.COALESCE_DEV_NO_AUTH;
      else process.env.COALESCE_DEV_NO_AUTH = prevNoAuth;
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
