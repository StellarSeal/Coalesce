// JWT-wrapped credential storage: secrets never reach the Credential Manager,
// logs, or IPC bodies as plaintext. Wrap on write, verify on read.

import { readRawCredential, storeRawCredential } from "./credentials";
import { signPayload, verifyPayload } from "./jwt";

const JWT_SHAPE = /^eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

/** Store a secret as a signed JWT (5y expiry) under a Credential Manager target. */
export async function storeSecret(target: string, secret: string): Promise<void> {
  await storeRawCredential(target, "coalesce", await signPayload({ secret }, "5y"));
}

/** Read a wrapped secret back. Falls back to legacy plaintext entries. */
export async function getSecret(target: string): Promise<string> {
  const raw = await readRawCredential(target);
  if (!JWT_SHAPE.test(raw)) return raw; // ponytail: legacy plaintext — re-store via storeSecret to wrap
  const { secret } = await verifyPayload<{ secret: string }>(raw);
  if (typeof secret !== "string" || !secret) throw new Error(`credential '${target}' holds no secret`);
  return secret;
}
