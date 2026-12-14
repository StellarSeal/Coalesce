import { describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initDb } from "../src/db";
import { upsertServer } from "../src/db/queries";
import { createPanelClientResolver } from "../src/mcp/client-resolver";
import daemonPkg from "../package.json";

describe("multi-panel MCP resolution", () => {
  test("resolves distinct panelUrl and secret per server and fails closed on unknown server", async () => {
    const db = initDb(":memory:");
    try {
      upsertServer(db, {
        name: "Alpha",
        panelUrl: "https://panel-a.example.com/",
        uuid: "srv-alpha",
        panelIdentifier: "alpha123",
        credentialsRef: "ref-a",
      });
      upsertServer(db, {
        name: "Beta",
        panelUrl: "https://panel-b.example.com",
        uuid: "srv-beta",
        panelIdentifier: "beta4567",
        credentialsRef: "ref-b",
      });

      const created: { url: string; key: string }[] = [];
      const resolver = createPanelClientResolver(db, null, {
        secretReader: async (ref) => (ref === "ref-a" ? "key-a" : ref === "ref-b" ? "key-b" : null),
        clientFactory: (url, key) => {
          created.push({ url, key });
          return { listServers: async () => ({ data: [] }) } as never;
        },
      });

      const a = await resolver.resolveClient("alpha123");
      const b = await resolver.resolveClient("srv-beta");
      expect(a.targetUuid).toBe("alpha123");
      expect(b.targetUuid).toBe("beta4567");
      expect(created).toEqual([
        { url: "https://panel-a.example.com", key: "key-a" },
        { url: "https://panel-b.example.com", key: "key-b" },
      ]);

      // Caching reuses existing client
      await resolver.resolveClient("srv-alpha");
      expect(created).toHaveLength(2);

      // Fail closed on unknown server without fallback
      await expect(resolver.resolveClient("unknown-srv")).rejects.toThrow("unknown server");

      // Multi-panel listAllServers respects scoping
      const scoped = (await resolver.listAllServers("srv-alpha")) as { data: { attributes: { name: string } }[] };
      expect(scoped.data).toHaveLength(1);
      expect(scoped.data[0].attributes.name).toBe("Alpha");
    } finally {
      db.close();
    }
  });

  test("stdio MCP initialize handshake reports manifest-derived daemonPkg.version (0.1 handoff note)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "coalesce-mcp-init-"));
    const dbPath = join(dir, "coalesce.db");
    const db = initDb(dbPath);
    db.close();

    const serverScript = join(import.meta.dir, "../src/mcp/server.ts");
    const child = spawn("bun", ["run", serverScript], {
      env: { ...process.env, COALESCE_DB_PATH: dbPath, COALESCE_PANEL_URL: "", COALESCE_PTERO_KEY: "", COALESCE_CRED_REF: "", COALESCE_TEST_EPHEMERAL_KEY: "1" },
      stdio: ["pipe", "pipe", "pipe"],
    });

    try {
      const response = await new Promise<{ result?: { serverInfo?: { version?: string; name?: string } } }>((resolve, reject) => {
        let buf = "";
        const timer = setTimeout(() => reject(new Error("MCP initialize timed out")), 10_000);
        child.stdout.on("data", (chunk: Buffer) => {
          buf += chunk.toString("utf8");
          for (const line of buf.split("\n")) {
            const trimmed = line.trim();
            if (!trimmed.startsWith("{")) continue;
            try {
              const msg = JSON.parse(trimmed) as { id?: number; result?: { serverInfo?: { version?: string; name?: string } } };
              if (msg.id === 1) {
                clearTimeout(timer);
                resolve(msg);
              }
            } catch {
              // wait for complete JSON line
            }
          }
        });
        child.stderr.on("data", () => {});
        child.on("error", (err) => {
          clearTimeout(timer);
          reject(err);
        });
        child.on("exit", (code) => {
          clearTimeout(timer);
          reject(new Error(`MCP server exited early with code ${code}`));
        });
        child.stdin.write(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: {
              protocolVersion: "2024-11-05",
              capabilities: {},
              clientInfo: { name: "test-client", version: "0.0.1" },
            },
          }) + "\n"
        );
      });

      expect(response.result?.serverInfo?.name).toBe("coalesce-pterodactyl");
      expect(response.result?.serverInfo?.version).toBe(daemonPkg.version);
    } finally {
      const exited = new Promise<void>((resolve) => {
        if (child.exitCode !== null) return resolve();
        child.once("exit", () => resolve());
      });
      child.stdin.end();
      child.kill();
      await Promise.race([exited, new Promise((r) => setTimeout(r, 2000))]);
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      } catch {
        // Windows SQLite WAL handle may release slightly after process teardown.
      }
    }
  });
});
