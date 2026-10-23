// I4 gate: the JWT signing key bootstraps once (concurrent sign/verify share
// a single read), the env var wins without touching the store, and a failed
// bootstrap resets the memo so the next call retries (isolated subprocess).

import { test, expect } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { signPayload, verifyPayload } from "./jwt";
import { fakeCredentialStore, jwtModuleUrl } from "./fake-store.test-helper";

test("env var wins without reading the store", async () => {
  const prev = process.env.COALESCE_JWT_SECRET;
  process.env.COALESCE_JWT_SECRET = "env-key-0123456789abcdef";
  const store = fakeCredentialStore({});
  try {
    const token = await signPayload({ x: 1 });
    expect((await verifyPayload<{ x: number }>(token)).x).toBe(1);
    expect(store.reads().filter((t) => t === "coalesce/jwt-secret")).toHaveLength(0);
  } finally {
    store.restore();
    process.env.COALESCE_JWT_SECRET = prev;
  }
});

test("concurrent signs share one bootstrap read", async () => {
  const prev = process.env.COALESCE_JWT_SECRET;
  delete process.env.COALESCE_JWT_SECRET;
  const store = fakeCredentialStore({ "coalesce/jwt-secret": "stored-key-0123456789abcdef" });
  try {
    const tokens = await Promise.all([signPayload({ a: 1 }), signPayload({ b: 2 }), signPayload({ c: 3 })]);
    expect(store.reads().filter((t) => t === "coalesce/jwt-secret")).toHaveLength(1);
    expect((await verifyPayload<{ c: number }>(tokens[2])).c).toBe(3);
    expect(store.reads().filter((t) => t === "coalesce/jwt-secret")).toHaveLength(1); // still memoized
  } finally {
    store.restore();
    process.env.COALESCE_JWT_SECRET = prev;
  }
});

test("a failed bootstrap resets the memo - the next call retries (isolated process)", async () => {
  // Module-level memo state cannot be reset in-process; run the scenario in a
  // fresh subprocess with a scripted fake store.
  const dir = mkdtempSync(join(tmpdir(), "coalesce-jwt-retry-"));
  const script = join(dir, "run.ts");
  const body = `
    const { signPayload } = await import(${JSON.stringify(jwtModuleUrl())});
    delete process.env.COALESCE_JWT_SECRET;
    let calls = 0;
    const streamOf = (t) => new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(t)); c.close(); } });
    (Bun).spawn = (cmd) => {
      calls++;
      // call 1: key read fails; call 2: bootstrap store fails; afterwards: succeed.
      if (calls <= 2) return { stdout: streamOf(""), stderr: streamOf("x"), exited: Promise.resolve(1), kill: () => {} };
      return { stdout: streamOf(""), stderr: streamOf(""), exited: Promise.resolve(0), kill: () => {} };
    };
    try {
      await signPayload({ a: 1 });
      console.log("UNEXPECTED-NO-THROW");
    } catch {
      console.log("FIRST-REJECTED");
    }
    await signPayload({ b: 2 }); // memo was reset - this must retry and succeed
    console.log("RETRY-OK");
  `;
  writeFileSync(script, body);
  try {
    const proc = Bun.spawn(["bun", script], { stdout: "pipe", stderr: "pipe" });
    const out = (await new Response(proc.stdout).text()).trim();
    expect(out).toContain("FIRST-REJECTED");
    expect(out).toContain("RETRY-OK");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
