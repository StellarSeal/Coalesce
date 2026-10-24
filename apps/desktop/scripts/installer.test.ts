import { test, expect } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { publishInstallers } from "./installer";

test("installer publishing copies both bundles with checksums, refuses stale output", async () => {
  const root = mkdtempSync(join(tmpdir(), "coalesce-installer-"));
  try {
    const bundles = join(root, "bundles"); const output = join(root, "installer");
    const names = ["Coalesce_26.10.0_x64-setup.exe", "Coalesce_26.10.0_x64_en-US.msi"];
    for (const [dir, name] of [["nsis", names[0]], ["msi", names[1]]]) {
      mkdirSync(join(bundles, dir), { recursive: true });
      writeFileSync(join(bundles, dir, name), "bundle data");
    }
    expect(await publishInstallers(bundles, output, "26.10.0", 0)).toEqual(names.map((n) => join(output, n)));
    expect(readFileSync(join(output, names[0]), "utf8")).toBe("bundle data");
    const sums = readFileSync(join(output, "Coalesce_26.10.0_SHA256SUMS.txt"), "utf8");
    expect(sums.trim().split("\n")).toHaveLength(2);
    expect(sums).toMatch(/^[a-f0-9]{64}  Coalesce_/);
    const staleOutput = join(root, "stale");
    await expect(publishInstallers(bundles, staleOutput, "26.10.0", Date.now() + 60_000)).rejects.toThrow("stale");
    expect(existsSync(staleOutput)).toBe(false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
