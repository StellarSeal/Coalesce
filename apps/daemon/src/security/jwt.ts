import { SignJWT, jwtVerify } from "jose";

// HS256 with a local secret. Secret lives in Windows Credential Manager;
// COALESCE_JWT_SECRET is the escape hatch for dev.

function secret(): Uint8Array {
  const s = process.env.COALESCE_JWT_SECRET;
  if (!s) throw new Error("COALESCE_JWT_SECRET not set");
  return new TextEncoder().encode(s);
}

export function signPayload(payload: Record<string, unknown>): Promise<string> {
  return new SignJWT(payload)
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt()
    .setExpirationTime("1h")
    .sign(secret());
}

export async function verifyPayload<T = Record<string, unknown>>(token: string): Promise<T> {
  const { payload } = await jwtVerify(token, secret());
  return payload as T;
}
