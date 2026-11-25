import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { probe } from "../src/agent/detect";

// A .cmd shim whose grandchild (ping) outlives cmd.exe and holds the pipes open,
// like an npm-installed CLI that hangs on --version.
test.skipIf(process.platform !== "win32")("probe honors its deadline when a shim's grandchild hangs", async () => {
  const dir = mkdtempSync(join(tmpdir(), "probe-"));
  const shim = join(dir, "slow.cmd");
  writeFileSync(shim, "@ping -n 30 127.0.0.1\r\n");
  try {
    const started = Date.now();
    const r = await probe([shim], 500);
    expect(r.code).toBeNull();
    expect(Date.now() - started).toBeLessThan(5_000);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 15_000);

test("probe returns the exit code and output of a fast command", async () => {
  const r = await probe([process.execPath, "--version"], 5_000);
  expect(r.code).toBe(0);
  expect(r.stdout.trim().length).toBeGreaterThan(0);
});
