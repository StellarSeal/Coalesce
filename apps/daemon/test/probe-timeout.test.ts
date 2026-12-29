import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { probe } from "../src/agent/detect";

test("version and model probes receive no daemon credentials or inherited turn grants", async () => {
  // Supply the environment at startup. Bun on Windows can inherit the original
  // process environment even after process.env assignments in the test.
  const keys = ["COALESCE_IPC_TOKEN", "COALESCE_TURN_TOKEN", "COALESCE_PTERO_KEY", "COALESCE_CRED_REF", "KEEP_ME"];
  const report = `console.log(JSON.stringify(${JSON.stringify(keys)}.filter(k => process.env[k] === "fixture")))`;
  const child = Bun.spawn([process.execPath, "-e", `
    import { probe } from "./src/agent/detect";
    const result = await probe([process.execPath, "-e", ${JSON.stringify(report)}], 3_000);
    if (result.code !== 0) throw new Error("fixture probe failed");
    console.log(result.stdout);
  `], {
    cwd: join(import.meta.dir, ".."),
    env: { ...process.env, ...Object.fromEntries(keys.map(k => [k, "fixture"])) },
    stdout: "pipe",
  });
  const out = await new Response(child.stdout).text();
  expect(await child.exited).toBe(0);
  expect(JSON.parse(out)).toEqual(["KEEP_ME"]);
});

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
