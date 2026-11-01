import { expect, test } from "bun:test";
import { homedir } from "node:os";
import { join } from "node:path";
import { dataDirectory, databasePath } from "../src/paths";
import { CredentialMissingError, readRawCredential, storeRawCredential } from "../src/security/credentials";

test("macOS stores data outside the app bundle", () => {
  if (process.platform !== "darwin") return;
  expect(dataDirectory()).toBe(join(homedir(), "Library", "Application Support", "Coalesce"));
  expect(databasePath()).toBe(process.env.COALESCE_DB_PATH ?? join(dataDirectory(), "coalesce.db"));
});

test("macOS credential targets reject injection before Keychain access", async () => {
  if (process.platform !== "darwin") return;
  await expect(readRawCredential("invalid;target")).rejects.toThrow("invalid credential target");
  await expect(storeRawCredential("invalid;target", "unused", "test")).rejects.toThrow("invalid credential target");
});

test.skipIf(process.env.COALESCE_KEYCHAIN_TEST !== "1" || process.platform !== "darwin")("macOS Keychain round-trip", async () => {
  const target = `coalesce/test-${crypto.randomUUID()}`;
  try {
    await expect(readRawCredential(target)).rejects.toBeInstanceOf(CredentialMissingError);
    await storeRawCredential(target, "unused", "test-é\nsecond line");
    expect(await readRawCredential(target)).toBe("test-é\nsecond line");
  } finally {
    await Bun.secrets.delete({ service: "vn.lucky.coalesce.credentials", name: target.replace(/[/\\]/g, "_").toLowerCase() });
  }
});
