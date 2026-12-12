import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initDb } from "../src/db";
import { upsertServer } from "../src/db/queries";
import { listKnowledgeClaims, listKnowledgeDocuments, searchKnowledge } from "../src/knowledge/bank";
import { importKnowledgeDirectory } from "../src/knowledge/importer";

describe("knowledge bank .stellabot-style importer", () => {
  test("imports MD/JSON/CSV non-destructively while skipping work/, logs, scripts, and credentials", () => {
    const src = mkdtempSync(join(tmpdir(), "coalesce-kimp-src-"));
    const ws = mkdtempSync(join(tmpdir(), "coalesce-kimp-ws-"));
    const db = initDb(":memory:");
    try {
      upsertServer(db, {
        name: "SkyBlock",
        panelUrl: "https://panel.example.com",
        uuid: "srv-sky",
        credentialsRef: "cred-sky",
      });

      mkdirSync(join(src, "items"), { recursive: true });
      mkdirSync(join(src, "deepseek", "work"), { recursive: true });
      mkdirSync(join(src, "raid", "bosses"), { recursive: true });
      mkdirSync(join(src, ".sftp"), { recursive: true });

      const overviewOriginal = `# SkyBlock Server\n- [observed] Runs Paper 1.21.4\n- api_key=sk-secret9999999999999999\n`;
      writeFileSync(join(src, "skyop-server.md"), overviewOriginal, "utf8");
      writeFileSync(join(src, "items", "prices.csv"), "item,price\nDiamond,100\n", "utf8");
      writeFileSync(join(src, "items", "summary.json"), JSON.stringify({ tier: "epic" }), "utf8");
      writeFileSync(join(src, "raid", "bosses", "titan.md"), "# Titan Boss\nSpawns on Sunday.\n", "utf8");
      // Should be skipped:
      writeFileSync(join(src, "deepseek", "work", "_peek.py"), "print('hi')\n", "utf8");
      writeFileSync(join(src, "deepseek", "work", "scratch.md"), "# Scratch\n", "utf8");
      writeFileSync(join(src, "credentials.json"), '{"token":"nope"}', "utf8");
      writeFileSync(join(src, ".salt"), "abc", "utf8");
      writeFileSync(join(src, ".sftp", "config.json"), '{"pass":"nope"}', "utf8");
      writeFileSync(join(src, "run.log"), "noisy log", "utf8");

      // Dry run first: writes nothing to DB
      const dry = importKnowledgeDirectory(db, {
        serverUuid: "srv-sky",
        sourceDir: src,
        workspacePath: ws,
        dryRun: true,
      });
      expect(dry.dryRun).toBe(true);
      expect(dry.imported).toHaveLength(4);
      expect(dry.errors).toHaveLength(0);
      expect(listKnowledgeDocuments(db, "srv-sky")).toHaveLength(0);

      // Real import
      const res = importKnowledgeDirectory(db, {
        serverUuid: "srv-sky",
        sourceDir: src,
        workspacePath: ws,
        defaultStatus: "published",
      });
      expect(res.imported).toHaveLength(4);
      expect(res.errors).toHaveLength(0);
      expect(res.skipped.some((s) => s.sourceRelPath === "deepseek/work")).toBe(true);
      expect(res.skipped.some((s) => s.sourceRelPath === "credentials.json")).toBe(true);
      expect(res.skipped.some((s) => s.sourceRelPath === ".sftp")).toBe(true);
      expect(res.skipped.some((s) => s.sourceRelPath === "run.log")).toBe(true);

      // Source untouched
      expect(readFileSync(join(src, "skyop-server.md"), "utf8")).toBe(overviewOriginal);

      // Search & redaction work
      const hits = searchKnowledge(db, "srv-sky", "Diamond");
      expect(hits).toHaveLength(1);
      expect(hits[0].scope).toBe("items");

      const skyDoc = listKnowledgeDocuments(db, "srv-sky").find((d) => d.sourcePath === "skyop-server.md");
      expect(skyDoc?.title).toBe("SkyBlock Server");
      expect(skyDoc?.contentRedacted).not.toContain("sk-secret9999999999999999");

      const claims = listKnowledgeClaims(db, "srv-sky", skyDoc?.id);
      expect(claims).toHaveLength(1);
    } finally {
      db.close();
      rmSync(src, { recursive: true, force: true });
      rmSync(ws, { recursive: true, force: true });
    }
  });
});
