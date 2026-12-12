// JWT-wrapped credential storage: secrets never reach the Credential Manager,
// logs, or IPC bodies as plaintext. Wrap on write, verify on read.
//
// I4: reads are coalesced through an in-process cache - a turn used to resolve
// the same secrets ~6x via repeated DPAPI spawns. Entries live <=60s (external
// rotation becomes visible then; no cross-process coherence - restarting the
// daemon always re-reads). JWT-wrapped entries also never outlive their
// VERIFIED exp. No negative cache: a failed read is dropped, not cached.

import { assertPublicCredentialTarget, deleteRawCredential, readRawCredential, storeRawCredential } from "./credentials";
import { signPayload, verifyPayload } from "./jwt";

const JWT_SHAPE = /^eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

const CACHE_TTL_MS = 60_000;
const CACHE_MAX = 128;

interface CacheEntry {
  promise: Promise<string>;
  expiresAt: number;
}

const cache = new Map<string, CacheEntry>();
const storeChains = new Map<string, Promise<void>>();

function evictIfNeeded(): void {
  while (cache.size >= CACHE_MAX) {
    const oldest = cache.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

function cacheRead(target: string): Promise<string> {
  const hit = cache.get(target);
  if (hit && hit.expiresAt > Date.now()) return hit.promise;
  const valuePromise = readRawCredential(target).then(async (raw) => {
    if (!JWT_SHAPE.test(raw)) return { v: raw, exp: undefined as number | undefined }; // legacy plaintext
    // exp is read only AFTER signature+expiry verification - never unverified.
    const { secret, exp } = await verifyPayload<{ secret: string; exp?: number }>(raw);
    if (typeof secret !== "string" || !secret) throw new Error(`credential '${target}' holds no secret`);
    return { v: secret, exp };
  });
  const promise = valuePromise.then((r) => r.v);
  const entry: CacheEntry = { promise, expiresAt: Date.now() + CACHE_TTL_MS };
  evictIfNeeded();
  cache.set(target, entry);
  void valuePromise.then(
    (r) => {
      // JWT-wrapped: never outlive the verified exp (epoch seconds -> ms).
      if (typeof r.exp === "number") entry.expiresAt = Math.min(entry.expiresAt, r.exp * 1000);
    },
    () => {
      // Drop a rejected read so the next call retries - but only OUR entry:
      // a newer read/store may have replaced it meanwhile.
      if (cache.get(target)?.promise === promise) cache.delete(target);
    }
  );
  return promise;
}

/** Store a secret as a signed JWT (5y expiry) under a DPAPI target. */
export async function storeSecret(target: string, secret: string): Promise<void> {
  assertPublicCredentialTarget(target);
  // Pre-write invalidate: an in-flight pre-write read must not repopulate a
  // stale value after this store settles. No plaintext entry is ever cached.
  cache.delete(target);
  const prev = storeChains.get(target) ?? Promise.resolve();
  const next = prev.then(async () => {
    await storeRawCredential(target, "coalesce", await signPayload({ secret }, "5y"));
  });
  const tail = next.catch(() => {}); // chain failures must not poison later writes
  storeChains.set(target, tail);
  void tail.then(() => {
    if (storeChains.get(target) === tail) storeChains.delete(target); // drop settled tails
  });
  try {
    await next;
  } finally {
    if (cache.get(target)) cache.delete(target); // post-write invalidate (success or failure)
  }
}

/** Read a wrapped secret back. Falls back to legacy plaintext entries. */
export async function getSecret(target: string): Promise<string> {
  assertPublicCredentialTarget(target);
  return cacheRead(target);
}

/** Delete a stored secret and evict its in-memory cache entry. */
export async function deleteSecret(target: string): Promise<boolean> {
  assertPublicCredentialTarget(target);
  cache.delete(target);
  const prev = storeChains.get(target) ?? Promise.resolve();
  const next = prev.then(() => deleteRawCredential(target));
  const tail = next.then(
    () => undefined,
    () => undefined
  );
  storeChains.set(target, tail);
  void tail.then(() => {
    if (storeChains.get(target) === tail) storeChains.delete(target);
  });
  try {
    return await next;
  } finally {
    cache.delete(target);
  }
}
