import { describe, expect, test } from "bun:test";
import { initDb } from "../src/db";
import { upsertServer } from "../src/db/queries";
import {
  addKnowledgeRelation,
  extractTaggedClaims,
  getKnowledgeDocument,
  listKnowledgeClaims,
  listKnowledgeDocuments,
  pseudonymizeIdentifier,
  pseudonymizeText,
  sanitizeFtsQuery,
  searchKnowledge,
  upsertKnowledgeDocument,
  upsertKnowledgeEntity,
} from "../src/knowledge/bank";

function makeDb() {
  const db = initDb(":memory:");
  upsertServer(db, {
    name: "Alpha",
    panelUrl: "https://panel.example.com",
    uuid: "srv-alpha",
    credentialsRef: "cred-alpha",
  });
  upsertServer(db, {
    name: "Beta",
    panelUrl: "https://panel.example.com",
    uuid: "srv-beta",
    credentialsRef: "cred-beta",
  });
  return db;
}

describe("knowledge bank ingest and FTS5 search", () => {
  test("pseudonymizeIdentifier is deterministic per salt and pseudonymizeText masks names", () => {
    const a1 = pseudonymizeIdentifier("salt-1", "Steve");
    const a2 = pseudonymizeIdentifier("salt-1", "steve");
    const b1 = pseudonymizeIdentifier("salt-2", "Steve");
    expect(a1).toMatch(/^P\d{5}$/);
    expect(a1).toBe(a2);
    expect(a1).not.toBe(b1);

    const masked = pseudonymizeText("salt-1", "player:Steve traded with Alex", ["Alex"]);
    expect(masked).not.toContain("Steve");
    expect(masked).not.toContain("Alex");
    expect(masked).toContain(`player:${a1}`);
  });

  test("extractTaggedClaims parses observed, owner, and inferred claims with confidence", () => {
    const claims = extractTaggedClaims(`
- [observed] Runs Paper 1.21.4 on Java 21
- [owner:0.99] Economy wipes occur on major seasons only
* [inferred] Lag spikes correlate with chunk generation
- plain note without tag
`);
    expect(claims.length).toBe(3);
    expect(claims[0].tag).toBe("observed");
    expect(claims[0].confidence).toBe(0.85);
    expect(claims[1].tag).toBe("owner");
    expect(claims[1].confidence).toBe(0.99);
    expect(claims[2].tag).toBe("inferred");
    expect(claims[2].confidence).toBe(0.55);
  });

  test("upsertKnowledgeDocument redacts secrets, syncs FTS5, and extracts candidate claims", () => {
    const db = makeDb();
    try {
      const doc = upsertKnowledgeDocument(db, {
        serverUuid: "srv-alpha",
        path: "docs/plugins.md",
        title: "Plugin Inventory",
        format: "markdown",
        scope: "plugins",
        status: "published",
        classification: "operator_internal",
        createdBy: "test",
        content: `
# Plugins
- [observed] LuckPerms handles permissions and Vault bridges economy
- api_key=sk-1234567890abcdefghij
`,
      });
      expect(doc.contentRedacted).not.toContain("sk-1234567890abcdefghij");
      expect(doc.contentRedacted).toContain("[redacted]");

      const fetched = getKnowledgeDocument(db, "srv-alpha", "docs/plugins.md");
      expect(fetched?.id).toBe(doc.id);
      expect(getKnowledgeDocument(db, "srv-beta", "docs/plugins.md")).toBeNull();

      const claims = listKnowledgeClaims(db, "srv-alpha", doc.id);
      expect(claims.length).toBe(1);
      expect(claims[0].status).toBe("candidate");
      expect(claims[0].statement).toContain("LuckPerms");

      // Re-upsert updates content & FTS cleanly
      upsertKnowledgeDocument(db, {
        serverUuid: "srv-alpha",
        path: "docs/plugins.md",
        title: "Plugin Inventory",
        format: "markdown",
        scope: "plugins",
        status: "published",
        classification: "operator_internal",
        createdBy: "test",
        content: "- [observed] MythicMobs handles custom boss encounters",
      });
      expect(searchKnowledge(db, "srv-alpha", "LuckPerms").length).toBe(0);
      expect(searchKnowledge(db, "srv-alpha", "MythicMobs").length).toBe(1);
    } finally {
      db.close();
    }
  });

  test("searchKnowledge enforces server isolation, status/classification gates, and query sanitization", () => {
    const db = makeDb();
    try {
      upsertKnowledgeDocument(db, {
        serverUuid: "srv-alpha",
        path: "docs/public.md",
        title: "Public Economy",
        format: "markdown",
        scope: "economy",
        status: "published",
        classification: "public_server",
        createdBy: "test",
        content: "Auction tax is 5 percent on SkyBlock.",
      });
      upsertKnowledgeDocument(db, {
        serverUuid: "srv-alpha",
        path: "candidates/draft.md",
        title: "Draft Economy",
        format: "markdown",
        scope: "economy",
        status: "candidate",
        classification: "operator_internal",
        createdBy: "test",
        content: "Auction draft tax idea 10 percent.",
      });
      upsertKnowledgeDocument(db, {
        serverUuid: "srv-alpha",
        path: "docs/secret.md",
        title: "Sensitive Local Economy",
        format: "markdown",
        scope: "economy",
        status: "published",
        classification: "sensitive_local",
        createdBy: "test",
        content: "Auction salt and local audit notes.",
      });
      upsertKnowledgeDocument(db, {
        serverUuid: "srv-beta",
        path: "docs/beta.md",
        title: "Beta Economy",
        format: "markdown",
        scope: "economy",
        status: "published",
        classification: "public_server",
        createdBy: "test",
        content: "Auction tax on Beta is 2 percent.",
      });

      const defaultHits = searchKnowledge(db, "srv-alpha", "Auction");
      expect(defaultHits.map((h) => h.path)).toEqual(["docs/public.md"]);

      const withCandidates = searchKnowledge(db, "srv-alpha", "Auction", { includeCandidates: true });
      expect(withCandidates.map((h) => h.path).sort()).toEqual(["candidates/draft.md", "docs/public.md"]);

      const withSensitive = searchKnowledge(db, "srv-alpha", "Auction", { includeSensitive: true });
      expect(withSensitive.map((h) => h.path).sort()).toEqual(["docs/public.md", "docs/secret.md"]);

      expect(listKnowledgeDocuments(db, "srv-alpha").map((d) => d.path).sort()).toEqual([
        "candidates/draft.md",
        "docs/public.md",
      ]);

      // Malformed FTS5 punctuation/operators must not throw
      expect(sanitizeFtsQuery('AND OR "unclosed * (bad)')).toBe('"unclosed" "bad"');
      expect(searchKnowledge(db, "srv-alpha", 'Auction OR "(((***')).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  test("upserts knowledge entities and idempotent relations", () => {
    const db = makeDb();
    try {
      const e1 = upsertKnowledgeEntity(db, {
        serverUuid: "srv-alpha",
        entityType: "plugin",
        name: "SuperiorSkyblock2",
        summary: "Island core",
      });
      const e2 = upsertKnowledgeEntity(db, {
        serverUuid: "srv-alpha",
        entityType: "plugin",
        name: "Vault",
        summary: "Economy bridge",
      });
      expect(
        upsertKnowledgeEntity(db, {
          serverUuid: "srv-alpha",
          entityType: "plugin",
          name: "SuperiorSkyblock2",
          summary: "Updated island core",
        })
      ).toBe(e1);

      addKnowledgeRelation(db, {
        serverUuid: "srv-alpha",
        fromEntityId: e1,
        toEntityId: e2,
        relation: "depends_on",
      });
      addKnowledgeRelation(db, {
        serverUuid: "srv-alpha",
        fromEntityId: e1,
        toEntityId: e2,
        relation: "depends_on",
      });

      const relCount = (
        db.query("SELECT COUNT(*) AS c FROM knowledge_relations WHERE server_uuid = 'srv-alpha'").get() as {
          c: number;
        }
      ).c;
      expect(relCount).toBe(1);
    } finally {
      db.close();
    }
  });
});
