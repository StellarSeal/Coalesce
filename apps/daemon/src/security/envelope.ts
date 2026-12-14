// Synchronous AES-256-GCM at-rest envelope encryption for SQLite fields and workspace files.
// Key lifecycle: loaded/bootstrapped once asynchronously from OS vault (DPAPI / Keychain) at daemon boot;
// encrypted/decrypted synchronously via Node BoringSSL crypto so bun:sqlite transactions stay atomic.

import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import {
  CredentialMissingError,
  INTERNAL_DATA_KEY_TARGET,
  readRawCredential,
  storeRawCredential,
} from "./credentials";

const ENVELOPE_PREFIX = "enc:v1:";
const BINARY_MAGIC = Buffer.from("COALENC1", "ascii");
const IV_BYTES = 12;
const TAG_BYTES = 16;
const KEY_BYTES = 32;

export class DataEncryptionNotInitializedError extends Error {
  constructor() {
    super("data encryption key not initialized; call initDataEncryption() at startup");
  }
}

export class DataDecryptionError extends Error {
  constructor(message = "failed to decrypt envelope") {
    super(message);
  }
}

let cachedKey: Buffer | null = null;
let initPromise: Promise<void> | null = null;
let disableTestAutoKey = false;

/** True when running inside a compiled bun single-file executable (e.g. coalesce-daemon.exe). */
export function isCompiledSidecar(): boolean {
  const exec = process.execPath.replace(/\\/g, "/");
  return !/\/bun(?:\.exe)?$/i.test(exec);
}

function isTestRuntime(): boolean {
  if (isCompiledSidecar() || disableTestAutoKey) return false;
  if (process.env.NODE_ENV === "test" || process.env.BUN_ENV === "test") return true;
  if (process.env.COALESCE_TEST_EPHEMERAL_KEY === "1") return true;
  return process.argv.some((a) => /[\\/]test[\\/]|(?:\.test|\.spec)\.[cm]?[jt]sx?$/i.test(a));
}

function parseHexKey(raw: string): Buffer {
  const cleaned = raw.trim();
  if (!/^[0-9a-fA-F]{64}$/.test(cleaned)) {
    throw new Error("corrupt data encryption key material in vault");
  }
  return Buffer.from(cleaned, "hex");
}

function activeKey(): Buffer {
  if (cachedKey) return cachedKey;
  if (isTestRuntime()) {
    cachedKey = randomBytes(KEY_BYTES);
    return cachedKey;
  }
  throw new DataEncryptionNotInitializedError();
}

/**
 * Load (or, when `allowBootstrap` is true on first run, generate and persist)
 * the 32-byte master key in the OS vault. Safe for concurrent calls.
 */
export async function initDataEncryption(opts: { allowBootstrap?: boolean } = {}): Promise<void> {
  if (!isCompiledSidecar() && process.env.COALESCE_TEST_EPHEMERAL_KEY === "1") {
    activeKey();
    return;
  }
  if (cachedKey && !initPromise) return;
  if (initPromise) return initPromise;

  initPromise = (async () => {
    try {
      const hex = await readRawCredential(INTERNAL_DATA_KEY_TARGET);
      cachedKey = parseHexKey(hex);
    } catch (err) {
      if (!(err instanceof CredentialMissingError) || !opts.allowBootstrap) {
        throw err;
      }
      const generated = randomBytes(KEY_BYTES);
      const hex = generated.toString("hex");
      await storeRawCredential(INTERNAL_DATA_KEY_TARGET, "coalesce", hex);
      cachedKey = generated;
    }
  })().finally(() => {
    initPromise = null;
  });

  return initPromise;
}

/** Deterministic key injection for offline unit tests. */
export function initDataEncryptionForTests(key: Buffer = randomBytes(KEY_BYTES)): Buffer {
  if (key.length !== KEY_BYTES) {
    throw new Error(`data encryption key must be ${KEY_BYTES} bytes, got ${key.length}`);
  }
  disableTestAutoKey = false;
  cachedKey = Buffer.from(key);
  initPromise = null;
  return cachedKey;
}

/** Reset in-memory key state (tests only). */
export function resetDataEncryptionForTests(opts: { disableAutoKey?: boolean } = {}): void {
  cachedKey = null;
  initPromise = null;
  disableTestAutoKey = opts.disableAutoKey === true;
}

export function isEncryptedEnvelope(value: string): boolean {
  return value.startsWith(ENVELOPE_PREFIX);
}

export function isEncryptedBytes(buf: Uint8Array): boolean {
  return buf.length >= BINARY_MAGIC.length + IV_BYTES + TAG_BYTES && Buffer.compare(Buffer.from(buf.subarray(0, BINARY_MAGIC.length)), BINARY_MAGIC) === 0;
}

/**
 * Synchronously encrypt a UTF-8 string using AES-256-GCM bound to `aad`.
 * Format: `enc:v1:<base64url(iv)>:<base64url(ciphertext || tag)>`.
 */
export function encryptField(plaintext: string, aad: string): string {
  const key = activeKey();
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, iv, { authTagLength: TAG_BYTES });
  cipher.setAAD(Buffer.from(aad, "utf8"));
  const ct = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  const payload = Buffer.concat([ct, tag]);
  return `${ENVELOPE_PREFIX}${iv.toString("base64url")}:${payload.toString("base64url")}`;
}

/**
 * Synchronously decrypt an `enc:v1:` field.
 * Non-envelope strings pass through untouched for backward compatibility with legacy plaintext rows;
 * tampered, truncated, or wrong-AAD envelopes throw DataDecryptionError (fail closed).
 */
export function decryptField(stored: string, aad: string): string {
  if (!isEncryptedEnvelope(stored)) return stored;
  const key = activeKey();
  const rest = stored.slice(ENVELOPE_PREFIX.length);
  const colon = rest.indexOf(":");
  if (colon <= 0) {
    throw new DataDecryptionError(`malformed encrypted envelope for ${aad}`);
  }
  const ivB64 = rest.slice(0, colon);
  const payloadB64 = rest.slice(colon + 1);
  if (!ivB64 || !payloadB64 || payloadB64.includes(":")) {
    throw new DataDecryptionError(`malformed encrypted envelope for ${aad}`);
  }
  let iv: Buffer;
  let payload: Buffer;
  try {
    iv = Buffer.from(ivB64, "base64url");
    payload = Buffer.from(payloadB64, "base64url");
  } catch {
    throw new DataDecryptionError(`invalid base64url envelope for ${aad}`);
  }
  if (iv.length !== IV_BYTES || payload.length < TAG_BYTES) {
    throw new DataDecryptionError(`invalid envelope lengths for ${aad}`);
  }
  const ct = payload.subarray(0, payload.length - TAG_BYTES);
  const tag = payload.subarray(payload.length - TAG_BYTES);
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, iv, { authTagLength: TAG_BYTES });
    decipher.setAAD(Buffer.from(aad, "utf8"));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ct), decipher.final()]).toString("utf8");
  } catch {
    throw new DataDecryptionError(`authentication failed decrypting ${aad}`);
  }
}

export function encryptNullableField(value: string | null | undefined, aad: string): string | null {
  if (value === null || value === undefined) return null;
  return encryptField(value, aad);
}

export function decryptNullableField(value: string | null | undefined, aad: string): string | null {
  if (value === null || value === undefined) return null;
  return decryptField(value, aad);
}

/**
 * Synchronously encrypt binary bytes using `COALENC1` header + IV + GCM tag + ciphertext.
 */
export function encryptBytes(plain: Uint8Array, aad: string): Buffer {
  const key = activeKey();
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, iv, { authTagLength: TAG_BYTES });
  cipher.setAAD(Buffer.from(aad, "utf8"));
  const ct = Buffer.concat([cipher.update(plain), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([BINARY_MAGIC, iv, tag, ct]);
}

/**
 * Synchronously decrypt `COALENC1` binary payload. Unmarked payloads pass through as legacy/raw bytes;
 * payloads beginning with `COALENC1` fail closed on authentication errors.
 */
export function decryptBytes(stored: Uint8Array, aad: string): Buffer {
  const buf = Buffer.from(stored);
  if (buf.length < BINARY_MAGIC.length || Buffer.compare(buf.subarray(0, BINARY_MAGIC.length), BINARY_MAGIC) !== 0) {
    return buf;
  }
  if (buf.length < BINARY_MAGIC.length + IV_BYTES + TAG_BYTES) {
    throw new DataDecryptionError(`malformed binary envelope for ${aad}`);
  }
  const key = activeKey();
  const ivStart = BINARY_MAGIC.length;
  const tagStart = ivStart + IV_BYTES;
  const ctStart = tagStart + TAG_BYTES;
  const iv = buf.subarray(ivStart, tagStart);
  const tag = buf.subarray(tagStart, ctStart);
  const ct = buf.subarray(ctStart);
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, iv, { authTagLength: TAG_BYTES });
    decipher.setAAD(Buffer.from(aad, "utf8"));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ct), decipher.final()]);
  } catch {
    throw new DataDecryptionError(`authentication failed decrypting binary ${aad}`);
  }
}
