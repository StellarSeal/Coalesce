import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { publishInstallers } from "../scripts/installer";

/** publishInstallers picks bundles by process.platform; swap it per test. */
function withPlatform<T>(platform: string, fn: () => Promise<T>): Promise<T> {
  const saved = Object.getOwnPropertyDescriptor(process, "platform")
    ?? { value: process.platform, writable: true };
  Object.defineProperty(process, "platform", { value: platform, configurable: true });
  return fn().finally(() => Object.defineProperty(process, "platform", saved));
}

function scratchDir() {
  const dir = mkdtempSync(join(tmpdir(), "coalesce-installer-"));
  return { dir, clean: () => rmSync(dir, { recursive: true, force: true }) };
}

test("darwin arm64 publishes fresh dmg with SHA256SUMS", async () => {
  const { dir, clean } = scratchDir();
  try {
    await withPlatform("darwin", async () => {
      const bundleRoot = join(dir, "bundle");
      const output = join(dir, "out");
      mkdirSync(join(bundleRoot, "dmg"), { recursive: true });
      writeFileSync(join(bundleRoot, "dmg", "Coalesce_9.9.9_aarch64.dmg"), "fake-dmg-bytes");
      const published = await publishInstallers(bundleRoot, output, "9.9.9", Date.now() - 60_000);
      expect(published).toEqual([join(output, "Coalesce_9.9.9_aarch64.dmg")]);
      const hash = createHash("sha256").update("fake-dmg-bytes").digest("hex");
      expect(readFileSync(join(output, "Coalesce_9.9.9_SHA256SUMS.txt"), "utf8")).toBe(
        `${hash}  Coalesce_9.9.9_aarch64.dmg\n`,
      );
    });
  } finally {
    clean();
  }
});

test("darwin rejects a stale dmg instead of republishing it", async () => {
  const { dir, clean } = scratchDir();
  try {
    await withPlatform("darwin", async () => {
      const bundleRoot = join(dir, "bundle");
      mkdirSync(join(bundleRoot, "dmg"), { recursive: true });
      writeFileSync(join(bundleRoot, "dmg", "Coalesce_9.9.9_aarch64.dmg"), "stale");
      await expect(publishInstallers(bundleRoot, join(dir, "out"), "9.9.9", Date.now() + 60_000)).rejects.toThrow(
        "Missing or stale installer",
      );
    });
  } finally {
    clean();
  }
});

test("windows x64 still publishes both nsis and msi bundles", async () => {
  const { dir, clean } = scratchDir();
  try {
    await withPlatform("win32", async () => {
      const bundleRoot = join(dir, "bundle");
      const output = join(dir, "out");
      mkdirSync(join(bundleRoot, "nsis"), { recursive: true });
      mkdirSync(join(bundleRoot, "msi"), { recursive: true });
      writeFileSync(join(bundleRoot, "nsis", "Coalesce_9.9.9_x64-setup.exe"), "exe");
      writeFileSync(join(bundleRoot, "msi", "Coalesce_9.9.9_x64_en-US.msi"), "msi");
      const published = await publishInstallers(bundleRoot, output, "9.9.9", Date.now() - 60_000);
      expect(published.map((p) => p.slice(p.lastIndexOf("/") + 1))).toEqual([
        "Coalesce_9.9.9_x64-setup.exe",
        "Coalesce_9.9.9_x64_en-US.msi",
      ]);
      const sums = readFileSync(join(output, "Coalesce_9.9.9_SHA256SUMS.txt"), "utf8");
      expect(sums).toContain("Coalesce_9.9.9_x64-setup.exe");
      expect(sums).toContain("Coalesce_9.9.9_x64_en-US.msi");
    });
  } finally {
    clean();
  }
});
