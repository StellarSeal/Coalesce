import { test, expect } from "bun:test";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertPublicCredentialTarget, storeRawCredential, readRawCredential } from "../../apps/daemon/src/security/credentials";
import { getSecret, storeSecret } from "../../apps/daemon/src/security/secrets";

test("public credential aliases cannot address the signing key", async () => {
  for (const target of ["coalesce/jwt-secret", "coalesce_jwt-secret", "COALESCE_JWT-SECRET"]) {
    expect(() => assertPublicCredentialTarget(target)).toThrow();
    await expect(getSecret(target)).rejects.toThrow();
    await expect(storeSecret(target, "unused")).rejects.toThrow();
  }
  expect(() => assertPublicCredentialTarget("coalesce/panel-test")).not.toThrow();
});

test("DPAPI round-trip uses stdin, preserving the existing format", async () => {
  if (process.platform !== "win32") return;
  const dir = mkdtempSync(join(tmpdir(), "coalesce-creds-"));
  const previous = process.env.APPDATA;
  process.env.APPDATA = dir;
  const originalSpawn = Bun.spawn;
  const secret = "offline-secret-\u00e9\nsecond line";
  let writes = 0;
  // Observe command arguments without logging their contents.
  Bun.spawn = ((argv: string[], options: any) => {
    if (argv[0] === "powershell" && argv.join(" ").includes("Protect($d")) {
      writes++;
      expect(argv.join(" ")).not.toContain(secret);
      expect(argv.join(" ")).not.toContain(Buffer.from(secret).toString("base64"));
      expect(options.stdin).toBe("pipe");
    }
    return originalSpawn(argv as any, options);
  }) as typeof Bun.spawn;
  try {
    await storeRawCredential("coalesce/offline-test", "unused", secret);
    expect(await readRawCredential("coalesce/offline-test")).toBe(secret);
    expect(writes).toBe(1);
    const encrypted = readFileSync(join(dir, "coalesce/creds/coalesce_offline-test.bin"));
    expect(encrypted.includes(Buffer.from(secret))).toBe(false);
  } finally {
    Bun.spawn = originalSpawn;
    if (previous === undefined) delete process.env.APPDATA;
    else process.env.APPDATA = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});
