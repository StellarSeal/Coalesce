import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findMcpExe } from "../src/agent/boundary";

test("installed sidecar wins over stale development override", () => {
  const dir = mkdtempSync(join(tmpdir(), "coalesce-sidecar-"));
  const saved = process.execPath;
  const override = process.env.COALESCE_MCP_EXE;
  try {
    process.execPath = join(dir, "coalesce-daemon.exe");
    const installed = join(dir, process.platform === "win32" ? "coalesce-mcp.exe" : "coalesce-mcp");
    const stale = join(dir, "old-mcp");
    writeFileSync(installed, "updated");
    writeFileSync(stale, "old");
    process.env.COALESCE_MCP_EXE = stale;
    expect(findMcpExe()).toBe(installed);
  } finally {
    process.execPath = saved;
    if (override === undefined) delete process.env.COALESCE_MCP_EXE;
    else process.env.COALESCE_MCP_EXE = override;
    rmSync(dir, { recursive: true, force: true });
  }
});
