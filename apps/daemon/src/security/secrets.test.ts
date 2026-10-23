// I4 gate (.agents/docs/frozen-latency-plan.md): reads coalesce (concurrent
// gets share one read, repeats hit the cache), entries expire (TTL and the
// VERIFIED exp), failures drop (no negative cache, no stale entry after a
// store), writes serialize per target, and the cache stays bounded.

import { test, expect } from "bun:test";
import { getSecret, storeSecret } from "./secrets";
import { signPayload } from "./jwt";
import { fakeCredentialStore } from "./fake-store.test-helper";

const KEY = "test-jwt-key-0123456789abcdef";
const realNow = Date.now;

test("concurrent gets share one read; repeats hit the cache", async () => {
  const store = fakeCredentialStore({ "coalesce/jwt-secret": KEY, "llm/api-key": "sk-test" });
  try {
    const [a, b] = await Promise.all([getSecret("llm/api-key"), getSecret("llm/api-key")]);
    expect(a).toBe("sk-test");
    expect(b).toBe("sk-test");
    expect(store.reads().filter((t) => t === "llm/api-key")).toHaveLength(1);
    await getSecret("llm/api-key");
    await getSecret("llm/api-key");
    expect(store.reads().filter((t) => t === "llm/api-key")).toHaveLength(1); // cached
  } finally {
    store.restore();
  }
});

test("a rejected read is dropped - the next call retries", async () => {
  const store = fakeCredentialStore({ "coalesce/jwt-secret": KEY });
  try {
    // Shape-valid JWT with a broken signature: verify must reject.
    store.files.set("t/bad", "eyJaaa.eyJbbb.bbb");
    await expect(getSecret("t/bad")).rejects.toThrow();
    const n = store.reads().filter((t) => t === "t/bad").length;
    expect(n).toBe(1);
    await expect(getSecret("t/bad")).rejects.toThrow(); // retried, not cached-negative
    expect(store.reads().filter((t) => t === "t/bad").length).toBe(n + 1);
  } finally {
    store.restore();
  }
});

test("TTL expiry causes a reread", async () => {
  const store = fakeCredentialStore({ "coalesce/jwt-secret": KEY, "t/ttl": "v1" });
  try {
    expect(await getSecret("t/ttl")).toBe("v1");
    (Date as { now: () => number }).now = () => realNow() + 61_000; // past the 60s TTL
    store.files.set("t/ttl", "v2");
    expect(await getSecret("t/ttl")).toBe("v2"); // fresh read saw the rotation
    expect(store.reads().filter((t) => t === "t/ttl")).toHaveLength(2);
  } finally {
    (Date as { now: () => number }).now = realNow;
    store.restore();
  }
});

test("a JWT-wrapped entry never outlives its verified exp", async () => {
  const store = fakeCredentialStore({ "coalesce/jwt-secret": KEY });
  try {
    // Short-lived wrap: the cache bound must be tighter than the 60s TTL.
    store.files.set("t/exp", await signPayload({ secret: "rot" }, "2s"));
    expect(await getSecret("t/exp")).toBe("rot");
    expect(store.reads().filter((t) => t === "t/exp")).toHaveLength(1);
    await new Promise((r) => setTimeout(r, 2_500)); // token genuinely expires (jose: real clock)
    await expect(getSecret("t/exp")).rejects.toThrow(); // bound forced a reread; verify failed
    expect(store.reads().filter((t) => t === "t/exp")).toHaveLength(2);
  } finally {
    store.restore();
  }
}, 10_000);

test("storeSecret invalidates before and after; failures leave no stale entry", async () => {
  const store = fakeCredentialStore({ "coalesce/jwt-secret": KEY, "t/rot": "old" });
  try {
    expect(await getSecret("t/rot")).toBe("old");
    await storeSecret("t/rot", "new");
    expect(store.writes().filter((t) => t === "t/rot")).toHaveLength(1);
    expect(await getSecret("t/rot")).toBe("new"); // fresh read after the store
    expect(store.reads().filter((t) => t === "t/rot")).toHaveLength(2);

    // A failing store must not poison or serve a stale cache entry.
    const realSpawn = Bun.spawn;
    (Bun as { spawn: typeof Bun.spawn }).spawn = ((cmd: string[]) => ({
      stdout: new ReadableStream<Uint8Array>({ start(c) { c.close(); } }),
      stderr: new ReadableStream<Uint8Array>({ start(c) { c.close(); } }),
      exited: Promise.resolve(1),
      kill: () => {},
    })) as unknown as typeof Bun.spawn;
    try {
      await expect(storeSecret("t/rot", "broken")).rejects.toThrow();
    } finally {
      (Bun as { spawn: typeof Bun.spawn }).spawn = realSpawn;
    }
    expect(await getSecret("t/rot")).toBe("new"); // reread, not a cached "broken"
  } finally {
    store.restore();
  }
});

test("concurrent same-target writes follow invocation order", async () => {
  const store = fakeCredentialStore({ "coalesce/jwt-secret": KEY });
  try {
    const order: string[] = [];
    const realSpawn2 = Bun.spawn;
    (Bun as { spawn: typeof Bun.spawn }).spawn = ((cmd: string[]) => {
      const script = cmd[cmd.length - 1] as string;
      const b64 = /FromBase64String\('([A-Za-z0-9+/=]+)'\)/.exec(script)?.[1] ?? "";
      const raw = Buffer.from(b64, "base64").toString("utf8");
      const payload = JSON.parse(Buffer.from(raw.split(".")[1] ?? "", "base64url").toString("utf8")) as { secret?: string };
      order.push(payload.secret ?? "?");
      return {
        stdout: new ReadableStream<Uint8Array>({ start(c) { c.close(); } }),
        stderr: new ReadableStream<Uint8Array>({ start(c) { c.close(); } }),
        exited: Promise.resolve(0),
        kill: () => {},
      } as never;
    }) as unknown as typeof Bun.spawn;
    try {
      const p1 = storeSecret("t/chain", "first-value-1234");
      const p2 = storeSecret("t/chain", "second-value-5678");
      await Promise.all([p1, p2]);
      expect(order).toEqual(["first-value-1234", "second-value-5678"]); // both ran, invocation order preserved
    } finally {
      (Bun as { spawn: typeof Bun.spawn }).spawn = realSpawn2;
    }
  } finally {
    store.restore();
  }
});

test("the cache is bounded - the oldest target is evicted first", async () => {
  const store = fakeCredentialStore({ "coalesce/jwt-secret": KEY });
  try {
    for (let i = 0; i < 130; i++) {
      store.files.set(`t/x${i}`, `v${i}`);
      await getSecret(`t/x${i}`);
    }
    const before = store.reads().filter((t) => t === "t/x0").length;
    await getSecret("t/x0"); // evicted (oldest) - must reread
    expect(store.reads().filter((t) => t === "t/x0").length).toBe(before + 1);
    const before129 = store.reads().filter((t) => t === "t/x129").length;
    await getSecret("t/x129"); // still resident
    expect(store.reads().filter((t) => t === "t/x129").length).toBe(before129);
  } finally {
    store.restore();
  }
});
