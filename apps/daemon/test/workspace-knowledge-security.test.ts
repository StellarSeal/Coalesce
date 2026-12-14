import { afterEach, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initDb } from "../src/db";
import { ensureWorkspace as ensureWorkspaceRow, upsertServer } from "../src/db/queries";
import { ensureKnowledgeLayout, readKnowledgeSalt } from "../src/knowledge/layout";
import { searchKnowledge, upsertKnowledgeDocument } from "../src/knowledge/bank";
import { initDataEncryptionForTests, isEncryptedBytes, isEncryptedEnvelope, resetDataEncryptionForTests } from "../src/security/envelope";
import {
  cacheFile,
  openWorkspace,
  readDoc,
  readLocal,
  readSetup,
  resolveInsideWorkspaceFiles,
  sweepStaleWorkspaceFiles,
  writeDoc,
  writePlan,
  writeSetup,
} from "../src/workspace";

const cleanups: Array<() => void> = [];

afterEach(() => {
  resetDataEncryptionForTests();
  while (cleanups.length) cleanups.pop()?.();
});

describe("workspace & knowledge security (Phase 2)", () => {
  test("resolveInsideWorkspaceFiles blocks setup.json, traversal, absolute paths, and symlink escapes", () => {
    const dir = mkdtempSync(join(tmpdir(), "coalesce-ws-contain-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const ws = openWorkspace(join(dir, "srv-1"));
    mkdirSync(ws.root, { recursive: true });
    writeFileSync(ws.setupFile, "{}\n", "utf8");

    const okPath = resolveInsideWorkspaceFiles(ws, "plugins/Essentials/config.yml");
    expect(okPath).toContain(join("files", "plugins", "Essentials", "config.yml"));

    for (const bad of ["", "   ", "../setup.json", "../../etc/passwd", "/etc/passwd", "C:\\Windows\\win.ini", ".", "./.."]) {
      expect(() => resolveInsideWorkspaceFiles(ws, bad)).toThrow();
    }

    // Even a relative name like "setup.json" resolves inside files/, NEVER ws.root/setup.json
    const nested = resolveInsideWorkspaceFiles(ws, "setup.json");
    expect(nested).toBe(join(ws.filesDir, "setup.json"));
    expect(nested).not.toBe(ws.setupFile);

    // Symlink escape inside files/ must fail closed (skip only if OS blocks symlinks unprivileged)
    const outsideDir = join(dir, "outside");
    mkdirSync(outsideDir, { recursive: true });
    const linkPath = join(ws.filesDir, "escape-link");
    let createdLink = false;
    try {
      symlinkSync(outsideDir, linkPath, process.platform === "win32" ? "junction" : "dir");
      createdLink = true;
    } catch {
      createdLink = false;
    }
    if (createdLink) {
      expect(() => resolveInsideWorkspaceFiles(ws, "escape-link/secret.yml")).toThrow(/escapes/i);
    }
  });

  test("workspace files, setup, docs, and plans redact secrets and encrypt on disk while supporting TTL sweep", () => {
    initDataEncryptionForTests(randomBytes(32));
    const dir = mkdtempSync(join(tmpdir(), "coalesce-ws-enc-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const ws = openWorkspace(join(dir, "srv-enc"));
    mkdirSync(ws.filesDir, { recursive: true });
    mkdirSync(ws.docsDir, { recursive: true });

    writeSetup(ws, { description: "Survival SMP", instructions: "secret-instruction-token" });
    const rawSetup = readFileSync(ws.setupFile, "utf8");
    expect(isEncryptedEnvelope(rawSetup)).toBe(true);
    expect(rawSetup).not.toContain("secret-instruction-token");
    expect(readSetup(ws).instructions).toBe("secret-instruction-token");

    const docName = writeDoc(ws, "notes", "Found api_key=sk-1234567890abcdefghij in config");
    const rawDoc = readFileSync(join(ws.docsDir, docName), "utf8");
    expect(isEncryptedEnvelope(rawDoc)).toBe(true);
    expect(rawDoc).not.toContain("sk-1234567890abcdefghij");
    expect(readDoc(ws, "notes")).toContain("[redacted]");
    expect(readDoc(ws, "notes")).not.toContain("sk-1234567890abcdefghij");

    const planName = writePlan(ws, "run1", "Update password=my-secret-db-pass");
    const rawPlan = readFileSync(join(ws.root, "plans", planName), "utf8");
    expect(isEncryptedEnvelope(rawPlan)).toBe(true);
    expect(rawPlan).not.toContain("my-secret-db-pass");

    const cachedRel = cacheFile(ws, "plugins/Vault/config.yml", "api-key: secret-vault-1234\nline2\n");
    expect(cachedRel).toBe("plugins/Vault/config.yml");
    const cachedFull = join(ws.filesDir, "plugins/Vault/config.yml");
    const rawCached = readFileSync(cachedFull);
    expect(isEncryptedBytes(rawCached)).toBe(true);
    expect(rawCached.toString("utf8")).not.toContain("secret-vault-1234");
    expect(readLocal(ws, "plugins/Vault/config.yml", {})).toContain("secret-vault-1234");

    // Mark cached file expired (>24h ago) and verify sweep prunes files/ without touching setup/docs/plans
    const oldTime = new Date(Date.now() - 48 * 60 * 60 * 1000);
    utimesSync(cachedFull, oldTime, oldTime);
    const swept = sweepStaleWorkspaceFiles(dir, 24 * 60 * 60 * 1000);
    expect(swept).toBe(1);
    expect(existsSync(cachedFull)).toBe(false);
    expect(existsSync(ws.setupFile)).toBe(true);
    expect(existsSync(join(ws.docsDir, docName))).toBe(true);
  });

  test("knowledge bank encrypts .salt and SQLite docs/claims/entities, auto-pseudonymizes without explicit salt, and leaves FTS5 empty", () => {
    initDataEncryptionForTests(randomBytes(32));
    const dir = mkdtempSync(join(tmpdir(), "coalesce-know-enc-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const layout = ensureKnowledgeLayout(dir);
    const rawSaltFile = readFileSync(layout.saltPath, "utf8");
    expect(isEncryptedEnvelope(rawSaltFile)).toBe(true);
    expect(readKnowledgeSalt(layout)).toMatch(/^[0-9a-f]{64}$/);

    const db = initDb(":memory:");
    cleanups.push(() => db.close());
    upsertServer(db, {
      name: "Alpha",
      panelUrl: "https://panel.internal",
      uuid: "srv-alpha",
      credentialsRef: "cred-alpha",
    });
    ensureWorkspaceRow(db, "srv-alpha", dir);

    const doc = upsertKnowledgeDocument(db, {
      serverUuid: "srv-alpha",
      path: "docs/incidents.md",
      title: "Incident Log",
      format: "markdown",
      scope: "ops_log",
      status: "published",
      createdBy: "mcp",
      content: "- [observed] Player player:Steve triggered chunk exploit with token=sk-secret9999999999999999",
    });

    // F-09: Auto-pseudonymization ran without caller passing explicit salt
    expect(doc.contentRedacted).not.toContain("Steve");
    expect(doc.contentRedacted).toContain("player:P");
    expect(doc.contentRedacted).not.toContain("sk-secret9999999999999999");

    // Raw SQL rows are encrypted and FTS5 shadow table has 0 rows
    const rawDoc = db.query("SELECT content_redacted FROM knowledge_documents WHERE id = ?").get(doc.id) as {
      content_redacted: string;
    };
    expect(isEncryptedEnvelope(rawDoc.content_redacted)).toBe(true);
    expect(rawDoc.content_redacted).not.toContain("chunk");

    const ftsCount = (db.query("SELECT COUNT(*) AS c FROM knowledge_documents_fts").get() as { c: number }).c;
    expect(ftsCount).toBe(0);

    // Decrypted BM25 search still finds and highlights matches cleanly
    const hits = searchKnowledge(db, "srv-alpha", "chunk exploit");
    expect(hits).toHaveLength(1);
    expect(hits[0].snippet.toLowerCase()).toContain("[chunk]");
    expect(hits[0].score).toBeLessThan(0);
  });
});
