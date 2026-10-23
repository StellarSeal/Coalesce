// MCP mutation gating: every remote mutation is blocked unless the explicit
// destructive env flag is set. Speaks real JSON-RPC over the stdio transport.

import { test, expect } from "bun:test";
import { initDb } from "../db/index";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

interface Proc extends ReturnType<typeof Bun.spawn> {}

/** MCP attaches to a daemon-owned schema (I2): it never initializes one itself. */
function makeOwnedDb(): string {
  const dir = mkdtempSync(join(tmpdir(), "coalesce-mcp-guard-"));
  initDb(join(dir, "coalesce.db")).close();
  return join(dir, "coalesce.db");
}

function startMcp(allowDestructive: string, dbPath: string): Proc {
  return Bun.spawn(["bun", "run", "./src/mcp/server.ts"], {
    env: {
      ...process.env,
      COALESCE_PANEL_URL: "http://127.0.0.1:1", // unroutable — client calls fail fast
      COALESCE_PTERO_KEY: "ptlc_fake",
      COALESCE_DB_PATH: dbPath,
      COALESCE_MCP_ALLOW_DESTRUCTIVE: allowDestructive,
    },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "ignore",
  }) as Proc;
}

interface RpcResult {
  id: number;
  text: string;
  isError: boolean;
}

/** Initialize the MCP session, call tools, collect {id → text} responses. */
async function callTools(proc: Proc, names: string[], timeoutMs = 15000): Promise<Map<number, RpcResult>> {
  const stdin = proc.stdin as unknown as { write: (s: string) => number };
  const send = (o: unknown) => stdin.write(JSON.stringify(o) + "\n");
  send({
    jsonrpc: "2.0",
    id: 0,
    method: "initialize",
    params: {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "coalesce-test", version: "0" },
    },
  });
  send({ jsonrpc: "2.0", method: "notifications/initialized" });
  names.forEach((name, i) =>
    send({
      jsonrpc: "2.0",
      id: i + 1,
      method: "tools/call",
      params: {
        name,
        arguments: {
          uuid: "fake",
          command: "stop",
          root: "/",
          files: [],
          source: "a",
          file: "a.tar.gz",
          name: "n",
          url: "http://x",
          directory: "/",
          key: "k",
          value: "v",
          schedule_id: 1,
          task_id: 1,
          action: "power",
          payload: "restart",
          time_offset: 0,
          database: "db",
          database_id: 1,
          backup_id: "b",
          email: "e@x",
          permissions: [],
          user_uuid: "u",
          docker_image: "img",
          signal: "restart",
          truncate: false,
          page: 1,
          path: "server.properties",
          content: "x",
        },
      },
    })
  );

  const results = new Map<number, RpcResult>();
  const reader = (proc.stdout as ReadableStream<Uint8Array>).getReader();
  const decoder = new TextDecoder();
  let buf = "";
  const deadline = Date.now() + timeoutMs;
  try {
    while (results.size < names.length && Date.now() < deadline) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value);
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        let msg: { id?: number; result?: { content?: { text?: string }[]; isError?: boolean } };
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (typeof msg.id === "number" && msg.id >= 1 && msg.result) {
          results.set(msg.id, {
            id: msg.id,
            text: String(msg.result.content?.[0]?.text ?? ""),
            isError: msg.result.isError === true,
          });
        }
      }
    }
  } finally {
    void reader.cancel().catch(() => {});
  }
  return results;
}

test("remote mutations blocked without the destructive flag", async () => {
  const dbPath = makeOwnedDb();
  const proc = startMcp("", dbPath);
  try {
    const r = await callTools(proc, ["send_command", "files_rename", "startup_variable_update", "console_send"]);
    expect(r.size).toBe(4);
    for (const res of r.values()) {
      expect(res.text).toContain("BLOCKED");
      expect(res.isError).toBe(false);
    }
  } finally {
    proc.kill();
    await proc.exited;
    // Windows: the just-killed child's file handles can linger a beat - retry the temp cleanup.
    for (let i = 0; i < 10; i++) {
      try {
        rmSync(dirname(dbPath), { recursive: true, force: true });
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 100));
      }
    }
  }
}, 30000);

test("flag enables mutations; reads stay ungated", async () => {
  const dbPath = makeOwnedDb();
  const proc = startMcp("1", dbPath);
  try {
    const r = await callTools(proc, ["send_command", "file_read"]);
    const send = r.get(1); // id 1 = send_command
    const read = r.get(2); // id 2 = file_read
    expect(send).toBeDefined();
    expect(read).toBeDefined();
    // Guard passed → real client call attempted → fails against the fake panel.
    expect(send!.isError).toBe(true);
    expect(send!.text.startsWith("error:")).toBe(true);
    expect(read!.isError).toBe(true);
    expect(read!.text.startsWith("error:")).toBe(true);
  } finally {
    proc.kill();
    await proc.exited;
    // Windows: the just-killed child's file handles can linger a beat - retry the temp cleanup.
    for (let i = 0; i < 10; i++) {
      try {
        rmSync(dirname(dbPath), { recursive: true, force: true });
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 100));
      }
    }
  }
}, 30000);
