import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initDb } from "../src/db";
import { promptMemories, upsertServer } from "../src/db/queries";
import { ensureWorkspace } from "../src/workspace";
import { TOOLS } from "../src/agent/tools";
import { redact } from "../src/security/redact";
import { isEncryptedEnvelope } from "../src/security/envelope";
import { buildChildEnv, scrubCoalesceEnv } from "../src/agent/detect";
import { matchesServerScope, filterScopedServers, filterServerListResponse } from "../src/mcp/scope";
import { timingSafeTokenEqual } from "../src/ipc/server";
import type { PterodactylClient } from "../src/api/pterodactyl";

describe("daemon security hardening", () => {
  test("matchesServerScope enforces exact or unambiguous 8-hex short/full UUID pairs", () => {
    const full = "a1b2c3d4-e5f6-4789-9abc-def012345678";
    const other = "deadbeef-e5f6-4789-9abc-def012345678";

    expect(matchesServerScope("", other)).toBe(true);
    expect(matchesServerScope(full, full)).toBe(true);
    expect(matchesServerScope("a1b2c3d4", full)).toBe(true);
    expect(matchesServerScope(full, "A1B2C3D4")).toBe(true);

    expect(matchesServerScope("a1b2c3d4", "")).toBe(false);
    expect(matchesServerScope("a1b2c3d4", other)).toBe(false);
    expect(matchesServerScope("a1b2c3d4", "a1b2")).toBe(false);
    expect(matchesServerScope("a1b2", full)).toBe(false);
    expect(matchesServerScope(full, other)).toBe(false);
  });

  test("filterScopedServers and filterServerListResponse preserve envelope shape", () => {
    const servers = [
      { attributes: { identifier: "a1b2c3d4", uuid: "a1b2c3d4-e5f6-4789-9abc-def012345678", name: "Allowed" } },
      { attributes: { identifier: "deadbeef", uuid: "deadbeef-e5f6-4789-9abc-def012345678", name: "Other" } },
    ];
    expect(filterScopedServers("a1b2c3d4", servers)).toHaveLength(1);
    expect(filterScopedServers("a1b2c3d4", servers)[0].attributes.name).toBe("Allowed");
    expect(filterScopedServers("", servers)).toHaveLength(2);

    const envelope = { object: "list", meta: { pagination: { total: 2 } }, data: servers };
    const filtered = filterServerListResponse("a1b2c3d4", envelope) as typeof envelope;
    expect(filtered.object).toBe("list");
    expect(filtered.meta.pagination.total).toBe(2);
    expect(filtered.data).toHaveLength(1);
    expect(filtered.data[0].attributes.name).toBe("Allowed");
  });

  test("scrubCoalesceEnv strips COALESCE_JWT_SECRET and sensitive Coalesce vars", () => {
    const env = scrubCoalesceEnv({
      PATH: "C:\\Windows\\System32",
      COALESCE_JWT_SECRET: "jwt-secret-value",
      COALESCE_LLM_API_KEY: "llm-key",
      COALESCE_PTERO_KEY: "ptlc_example1234567890123456",
      COALESCE_CRED_REF: "ptero/panel/client",
      COALESCE_IPC_TOKEN: "ipc-token",
      COALESCE_SERVER_UUID: "a1b2c3d4",
      CUSTOM_KEEP: "ok",
    });
    expect(env.COALESCE_JWT_SECRET).toBeUndefined();
    expect(env.COALESCE_LLM_API_KEY).toBeUndefined();
    expect(env.COALESCE_PTERO_KEY).toBeUndefined();
    expect(env.COALESCE_CRED_REF).toBeUndefined();
    expect(env.COALESCE_IPC_TOKEN).toBeUndefined();
    expect(env.PATH).toBe("C:\\Windows\\System32");
    expect(env.COALESCE_SERVER_UUID).toBe("a1b2c3d4");
    expect(env.CUSTOM_KEEP).toBe("ok");
  });

  test("buildChildEnv preserves explicit COALESCE_CRED_REF while stripping raw secrets", () => {
    const env = buildChildEnv(
      {
        COALESCE_CRED_REF: "ptero/panel/client",
        COALESCE_PANEL_URL: "https://panel.test",
        COALESCE_TURN_TOKEN: "tok-1",
        COALESCE_PTERO_KEY: "ptlc_must_be_dropped",
        COALESCE_IPC_TOKEN: "ipc-must-be-dropped",
        COALESCE_JWT_SECRET: "jwt-must-be-dropped",
        COALESCE_LLM_API_KEY: "llm-must-be-dropped",
        COALESCE_DATA_KEY: "data-key-must-be-dropped",
        COALESCE_MCP_ALLOW_DESTRUCTIVE: "1",
        COALESCE_DEV_NO_AUTH: "1",
      },
      {
        PATH: "C:\\Windows\\System32",
        COALESCE_CRED_REF: "host-ref-dropped",
        COALESCE_IPC_TOKEN: "host-ipc-dropped",
        COALESCE_JWT_SECRET: "host-jwt-dropped",
        COALESCE_MCP_ALLOW_DESTRUCTIVE: "1",
        COALESCE_DATA_KEY: "host-data-key-dropped",
        COALESCE_DEV_NO_AUTH: "1",
      }
    );
    expect(env.COALESCE_CRED_REF).toBe("ptero/panel/client");
    expect(env.COALESCE_PANEL_URL).toBe("https://panel.test");
    expect(env.COALESCE_TURN_TOKEN).toBe("tok-1");
    expect(env.COALESCE_PTERO_KEY).toBeUndefined();
    expect(env.COALESCE_IPC_TOKEN).toBeUndefined();
    expect(env.COALESCE_JWT_SECRET).toBeUndefined();
    expect(env.COALESCE_LLM_API_KEY).toBeUndefined();
    expect(env.COALESCE_DATA_KEY).toBeUndefined();
    expect(env.COALESCE_MCP_ALLOW_DESTRUCTIVE).toBeUndefined();
    expect(env.COALESCE_DEV_NO_AUTH).toBeUndefined();
    expect(env.PATH).toBe("C:\\Windows\\System32");
  });

  test("redact and native memory_write strip secrets before persisting", async () => {
    const dir = mkdtempSync(join(tmpdir(), "coalesce-sec-"));
    const prev = process.env.COALESCE_WORKSPACES;
    process.env.COALESCE_WORKSPACES = join(dir, "workspaces");
    const db = initDb(join(dir, "test.db"));
    try {
      upsertServer(db, {
        name: "Test",
        panelUrl: "https://panel.example.test",
        nodeId: 1,
        uuid: "a1b2c3d4",
        credentialsRef: "ptero/test/client",
      });
      const ws = ensureWorkspace(db, "a1b2c3d4");
      const memWrite = TOOLS.find((t) => t.schema.function.name === "memory_write");
      expect(memWrite).toBeDefined();

      const raw = "key=ptlc_1234567890abcdefghij1234 password=supersecretvalue Bearer eyJhbGciOiJIUzI1NiJ9.abcdefghij";
      await memWrite!.run(
        { kind: "context", content: raw },
        { client: {} as PterodactylClient, db, uuid: "a1b2c3d4", ws }
      );
      const row = db.query("SELECT content FROM server_memories LIMIT 1").get() as { content: string };
      expect(isEncryptedEnvelope(row.content)).toBe(true);
      expect(row.content).not.toContain("ptlc_1234567890abcdefghij1234");
      expect(row.content).not.toContain("supersecretvalue");
      expect(row.content).not.toContain("eyJhbGciOiJIUzI1NiJ9.abcdefghij");
      const memories = promptMemories(db, "a1b2c3d4");
      expect(memories).toHaveLength(1);
      expect(memories[0].content).toContain("[redacted]");
      expect(memories[0].content).toBe(redact(raw));
    } finally {
      db.close();
      if (prev === undefined) delete process.env.COALESCE_WORKSPACES;
      else process.env.COALESCE_WORKSPACES = prev;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("timingSafeTokenEqual handles valid, invalid, empty, and unequal-length inputs", () => {
    expect(timingSafeTokenEqual("abc-123", "abc-123")).toBe(true);
    expect(timingSafeTokenEqual("abc-124", "abc-123")).toBe(false);
    expect(timingSafeTokenEqual("", "")).toBe(false);
    expect(timingSafeTokenEqual("", "abc-123")).toBe(false);
    expect(timingSafeTokenEqual("abc-123", "")).toBe(false);
    expect(timingSafeTokenEqual("short", "much-longer-token")).toBe(false);
  });
});
