import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initDb } from "../src/db";
import { upsertServer, resolveServer, getServer } from "../src/db/queries";

describe("canonical server identity schema v2", () => {
  test("migrates v1 database to v2 and backfills server_id, panel_identifier, environment", () => {
    const dir = mkdtempSync(join(tmpdir(), "coalesce-v2-"));
    const dbPath = join(dir, "legacy.db");
    const raw = new Database(dbPath, { create: true });
    raw.exec(`
      CREATE TABLE servers (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        panel_url TEXT NOT NULL,
        node_id INTEGER,
        uuid TEXT NOT NULL UNIQUE,
        credentials_ref TEXT NOT NULL
      );
      INSERT INTO servers (name, panel_url, node_id, uuid, credentials_ref)
      VALUES ('Legacy', 'https://panel.example.test', 1, 'a1b2c3d4', 'ptero/legacy/client');
      PRAGMA user_version = 1;
    `);
    raw.close();

    const db = initDb(dbPath);
    try {
      const { user_version } = db.query("PRAGMA user_version").get() as { user_version: number };
      expect(user_version).toBe(6);
      const srv = getServer(db, "a1b2c3d4");
      expect(srv?.serverId).toBe("a1b2c3d4");
      expect(srv?.panelIdentifier).toBe("a1b2c3d4");
      expect(srv?.environment).toBe("production");
      expect(srv?.panelUuid).toBeNull();
    } finally {
      db.close();
    }

    // Secondary attach-only handle succeeds on migrated v2 DB.
    const attached = initDb(dbPath, { recover: false });
    try {
      expect(getServer(attached, "a1b2c3d4")?.serverId).toBe("a1b2c3d4");
    } finally {
      attached.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("upsertServer preserves immutable serverId, preserves omitted metadata, updates explicit environment, and rejects cross-panel collision", () => {
    const dir = mkdtempSync(join(tmpdir(), "coalesce-srv-"));
    const db = initDb(join(dir, "test.db"));
    try {
      const first = upsertServer(db, {
        name: "SkyOP",
        panelUrl: "https://panel.example.test",
        uuid: "c76d343a",
        credentialsRef: "ptero/p1/client",
        serverId: "srv-canonical-1",
        panelIdentifier: "custom-ident",
        panelUuid: "c76d343a-1111-2222-3333-444455556666",
        environment: "staging",
      });
      expect(first.serverId).toBe("srv-canonical-1");

      // Omitted panelIdentifier stays intact; explicit environment updates; serverId stays immutable.
      const updated = upsertServer(db, {
        name: "SkyOP Renamed",
        panelUrl: "https://panel.example.test/",
        uuid: "c76d343a",
        credentialsRef: "ptero/p1/client",
        serverId: "srv-should-not-overwrite",
        environment: "development",
      });
      expect(updated.name).toBe("SkyOP Renamed");
      expect(updated.serverId).toBe("srv-canonical-1");
      expect(updated.panelIdentifier).toBe("custom-ident");
      expect(updated.environment).toBe("development");

      // Different panel with the same identifier must fail explicitly instead of overwriting.
      expect(() =>
        upsertServer(db, {
          name: "Other Panel Server",
          panelUrl: "https://other.example.test",
          uuid: "c76d343a",
          credentialsRef: "ptero/p2/client",
        })
      ).toThrow(/already belongs to panel/);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("resolveServer resolves canonical/panel/short/full ids and fails closed on mixed exact+prefix ambiguity", () => {
    const dir = mkdtempSync(join(tmpdir(), "coalesce-res-"));
    const db = initDb(join(dir, "test.db"));
    try {
      const full = "a1b2c3d4-e5f6-4789-9abc-def012345678";
      upsertServer(db, {
        name: "One",
        panelUrl: "https://p1.example.test",
        uuid: "a1b2c3d4",
        credentialsRef: "ptero/p1/client",
        serverId: "srv-1",
        panelIdentifier: "a1b2c3d4",
        panelUuid: full,
      });

      expect(resolveServer(db, "srv-1")?.name).toBe("One");
      expect(resolveServer(db, "a1b2c3d4")?.name).toBe("One");
      expect(resolveServer(db, full)?.name).toBe("One");

      // Second server whose full UUID shares the exact 8-hex prefix creates mixed exact+prefix ambiguity.
      upsertServer(db, {
        name: "Two",
        panelUrl: "https://p2.example.test",
        uuid: "a1b2c3d4-0000-4789-9abc-def012345678",
        credentialsRef: "ptero/p2/client",
        serverId: "srv-2",
        panelIdentifier: "deadbeef",
      });
      expect(resolveServer(db, "a1b2c3d4")).toBeNull();
      expect(resolveServer(db, "A1B2C3D4")).toBeNull();
      expect(resolveServer(db, "SRV-1")).toBeNull();
      expect(resolveServer(db, full.toUpperCase())?.name).toBe("One");
      expect(resolveServer(db, "srv-1")?.name).toBe("One");
      expect(resolveServer(db, "srv-2")?.name).toBe("Two");
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
