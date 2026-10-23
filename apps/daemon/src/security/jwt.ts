import { SignJWT, jwtVerify } from "jose";
import { readRawCredential, storeRawCredential } from "./credentials";

// HS256 with a local secret. Resolution order:
//   1. COALESCE_JWT_SECRET env (dev escape hatch)
//   2. random 32-byte secret bootstrapped into Windows Credential Manager on first use
// Bootstrapping lets the daemon start clean on first run (no env) while keeping
// wrapped credentials verifiable across restarts.

const JWT_SECRET_TARGET = "coalesce/jwt-secret";

async function secret(): Promise<Uint8Array> {
  const env = process.env.COALESCE_JWT_SECRET;
  if (env && env.length >= 16) return new TextEncoder().encode(env);
  let s: string;
  try {
    s = await readRawCredential(JWT_SECRET_TARGET);
  } catch {
    s = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("hex");
    await storeRawCredential(JWT_SECRET_TARGET, "coalesce", s);
  }
  return new TextEncoder().encode(s);
}

export async function signPayload(
  payload: Record<string, unknown>,
  expires = "1h"
): Promise<string> {
  return new SignJWT(payload)
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt()
    .setExpirationTime(expires)
    .sign(await secret());
}

export async function verifyPayload<T = Record<string, unknown>>(token: string): Promise<T> {
  const { payload } = await jwtVerify(token, await secret());
  return payload as T;
}
