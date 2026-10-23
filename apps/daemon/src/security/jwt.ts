import { SignJWT, jwtVerify } from "jose";
import { readRawCredential, storeRawCredential } from "./credentials";

// HS256 with a local secret. Resolution order:
//   1. COALESCE_JWT_SECRET env (dev escape hatch)
//   2. random 32-byte secret bootstrapped into the DPAPI store on first use
// Bootstrapping lets the daemon start clean on first run (no env) while keeping
// wrapped credentials verifiable across restarts.
//
// I4: the stored key is memoized - concurrent sign/verify share one read.
// Rotating the env var or the stored key file requires a daemon restart.

const JWT_SECRET_TARGET = "coalesce/jwt-secret";

let secretMemo: Promise<Uint8Array> | undefined;

function secret(): Promise<Uint8Array> {
  const env = process.env.COALESCE_JWT_SECRET;
  if (env && env.length >= 16) return Promise.resolve(new TextEncoder().encode(env));
  // Concurrent callers share the bootstrap; a rejection resets the memo so the
  // next call retries instead of caching a failure.
  secretMemo ??= readRawCredential(JWT_SECRET_TARGET).then(
    (s) => new TextEncoder().encode(s),
    () => {
      secretMemo = undefined;
      const s = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("hex");
      return storeRawCredential(JWT_SECRET_TARGET, "coalesce", s).then(() => new TextEncoder().encode(s));
    }
  );
  return secretMemo;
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
