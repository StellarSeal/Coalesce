import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initDb } from "../src/db";
import { upsertServer } from "../src/db/queries";
import { consumeApproval, recordApproval } from "../src/agent/approval";

// The MCP guard consumes exactly this primitive; assert the contract it relies on,
// and that an attach-only (non-recovering) handle can write the consumption.
describe("MCP per-call approval contract", () => {
  test("approved call passes once, other args or run do not", () => {
    const dir = mkdtempSync(join(tmpdir(), "mcpg-"));
    const path = join(dir, "c.db");
    const owner = initDb(path);
    const srv = upsertServer(owner, { uuid: "u-1", name: "s", panelUrl: "http://p", credentialsRef: "r" } as never);
    recordApproval(owner, srv.uuid, "run-1", "file_write", { uuid: "u-1", path: "a.txt", content: "x" });
    owner.close();

    const mcp = initDb(path, { recover: false });
    const args = { content: "x", path: "a.txt", uuid: "u-1" }; // key order differs
    expect(consumeApproval(mcp, srv.uuid, "run-1", "file_write", { ...args, path: "b.txt" })).toBe(false);
    expect(consumeApproval(mcp, srv.uuid, "run-2", "file_write", args)).toBe(false);
    expect(consumeApproval(mcp, srv.uuid, "run-1", "file_delete", args)).toBe(false);
    expect(consumeApproval(mcp, srv.uuid, "run-1", "file_write", args)).toBe(true);
    expect(consumeApproval(mcp, srv.uuid, "run-1", "file_write", args)).toBe(false); // one-use
    mcp.close();
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("MCP guard wiring", () => {
  test("every guard(name) call names the tool it sits in", () => {
    const src = readFileSync(join(import.meta.dir, "..", "src", "mcp", "server.ts"), "utf8").split(/\r?\n/);
    let cur = "";
    let seen = 0;
    src.forEach((line, i) => {
      if (/^tool\(\s*$/.test(line)) cur = src[i + 1].match(/"([a-z_]+)"/)![1];
      else {
        const m = line.match(/^tool\(\s*"([a-z_]+)"/);
        if (m) cur = m[1];
      }
      const g = line.match(/guard\("([a-z_]+)", a\)/);
      if (g) {
        seen++;
        expect(g[1]).toBe(cur);
      }
    });
    expect(seen).toBe(28);
  });
});
