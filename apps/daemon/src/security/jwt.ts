import { SignJWT, jwtVerify } from "jose";
import { readRawCredential, storeRawCredential, CredentialMissingError, INTERNAL_JWT_SECRET_TARGET } from "./credentials";
import { isCompiledSidecar } from "./envelope";

// HS256 with a local secret. Resolution order:
//   1. COALESCE_JWT_SECRET env (dev/test escape hatch only — ignored in compiled binaries)
//   2. random 32-byte secret bootstrapped into the DPAPI store on first use
// Bootstrapping lets the daemon start clean on first run (no env) while keeping
// wrapped credentials verifiable across restarts.
//
// I4: the stored key is memoized - concurrent sign/verify share one read.
// Rotating the env var or the stored key file requires a daemon restart.

const JWT_SECRET_TARGET = INTERNAL_JWT_SECRET_TARGET;

let secretMemo: Promise<Uint8Array> | undefined;

function secret(): Promise<Uint8Array> {
  const env = !isCompiledSidecar() ? process.env.COALESCE_JWT_SECRET : undefined;
  if (env && env.length >= 16) return Promise.resolve(new TextEncoder().encode(env));
  // Concurrent callers share one load-or-bootstrap (memo held until it settles,
  // so two callers can never mint two keys); a final rejection resets the memo.
  secretMemo ??= loadOrBootstrap().catch((e: unknown) => {
    secretMemo = undefined;
    throw e;
  });
  return secretMemo;
}

async function loadOrBootstrap(): Promise<Uint8Array> {
  try {
    return new TextEncoder().encode(await readRawCredential(JWT_SECRET_TARGET));
  } catch (e) {
    // Only a never-stored key bootstraps. A transient read failure (timeout,
    // DPAPI error) must surface - overwriting the key orphans every wrapped secret.
    if (!(e instanceof CredentialMissingError)) throw e;
    const s = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("hex");
    await storeRawCredential(JWT_SECRET_TARGET, "coalesce", s);
    return new TextEncoder().encode(s);
  }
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
