// I3 gate (.agents/docs/frozen-latency-plan.md): credential subprocesses are
// async - pipes drain concurrently, a hung child is killed at the deadline,
// failures reject with sanitized errors, and the event loop stays responsive
// while a child runs. Offline fakes for the process; one real DPAPI round-trip.

import { test, expect } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { storeRawCredential, readRawCredential } from "./credentials";

const realSpawn = Bun.spawn;
const realSetTimeout = globalThis.setTimeout;

interface FakeProc {
  stdout: ReadableStream<Uint8Array>;
  stderr: ReadableStream<Uint8Array>;
  exited: Promise<number>;
  kill: () => void;
}

function streamOf(text: string, delayMs = 0): ReadableStream<Uint8Array> {
  return new ReadableStream({
    async start(c) {
      if (delayMs > 0) await new Promise((r) => realSetTimeout(r, delayMs));
      c.enqueue(new TextEncoder().encode(text));
      c.close();
    },
  });
}

function fakeSpawn(make: () => FakeProc): string[] {
  const scripts: string[] = [];
  (Bun as { spawn: typeof Bun.spawn }).spawn = ((cmd: string[]) => {
    scripts.push(cmd.join(" "));
    return make() as unknown as ReturnType<typeof Bun.spawn>;
  }) as typeof Bun.spawn;
  return scripts;
}

function restoreSpawn(): void {
  (Bun as { spawn: typeof Bun.spawn }).spawn = realSpawn;
}

test("store then read round-trips through the async subprocess", async () => {
  const scripts = fakeSpawn(() => ({
    stdout: streamOf(Buffer.from("s3cret", "utf8").toString("base64")),
    stderr: streamOf(""),
    exited: Promise.resolve(0),
    kill: () => {},
  }));
  try {
    await storeRawCredential("t/ok", "u", "s3cret");
    expect(await readRawCredential("t/ok")).toBe("s3cret");
    expect(scripts.length).toBe(2);
    expect(scripts[0]).not.toContain("s3cret"); // plaintext never reaches the script
  } finally {
    restoreSpawn();
  }
});

test("store resolves only after the child exits; the loop stays responsive", async () => {
  let exited = false;
  fakeSpawn(() => ({
    stdout: streamOf(""),
    stderr: streamOf(""),
    exited: new Promise<number>((r) => realSetTimeout(() => { exited = true; r(0); }, 60)),
    kill: () => {},
  }));
  try {
    const p = storeRawCredential("t/slow", "u", "x");
    let done = false;
    void p.then(() => { done = true; });
    await new Promise((r) => realSetTimeout(r, 20)); // timer fires while the child runs
    expect(exited).toBe(false);
    expect(done).toBe(false);
    await new Promise((r) => realSetTimeout(r, 80));
    expect(exited).toBe(true); // write awaited the exit
    expect(done).toBe(true);
  } finally {
    restoreSpawn();
  }
});

test("a failing child rejects with operation+target only - no stderr text", async () => {
  fakeSpawn(() => ({
    stdout: streamOf(""),
    stderr: streamOf("Add-Type : catastrophic boom"),
    exited: Promise.resolve(1),
    kill: () => {},
  }));
  try {
    let werr: unknown = undefined;
    try {
      await storeRawCredential("t/bad", "u", "x");
    } catch (e) {
      werr = e;
    }
    expect(werr).toBeInstanceOf(Error);
    expect((werr as Error).message).toBe("credential write failed for 't/bad'");
    expect((werr as Error).message).not.toContain("boom");
    let rerr: unknown = undefined;
    try {
      await readRawCredential("t/bad");
    } catch (e) {
      rerr = e;
    }
    expect((rerr as Error).message).toBe("credential read failed for 't/bad'");
  } finally {
    restoreSpawn();
  }
});

test("a hung child is killed at the deadline and the write rejects", async () => {
  let killed = false;
  fakeSpawn(() => {
    let closeStdout!: () => void;
    let releaseExit!: (code: number) => void;
    const stdout = new ReadableStream<Uint8Array>({ start(c) { closeStdout = () => c.close(); } });
    return {
      stdout,
      stderr: new ReadableStream<Uint8Array>({ start(c) { c.close(); } }),
      exited: new Promise<number>((r) => { releaseExit = r; }),
      kill: () => {
        killed = true;
        closeStdout();
        releaseExit(1);
      },
    };
  });
  // Fire the production 10s deadline almost immediately.
  (globalThis as { setTimeout: typeof setTimeout }).setTimeout = ((fn: () => void, ms?: number) =>
    realSetTimeout(fn, Math.min(ms ?? 0, 5))) as typeof setTimeout;
  try {
    await expect(storeRawCredential("t/hang", "u", "x")).rejects.toThrow("credential write failed for 't/hang'");
    expect(killed).toBe(true);
  } finally {
    (globalThis as { setTimeout: typeof setTimeout }).setTimeout = realSetTimeout;
    restoreSpawn();
  }
});

test("paths with apostrophes are quoted for PowerShell", async () => {
  const dir = mkdtempSync(join(tmpdir(), "coalesce-cred-quote-"));
  const prev = process.env.APPDATA;
  process.env.APPDATA = `${dir}\\Stella's corner`;
  const scripts = fakeSpawn(() => ({
    stdout: streamOf(""),
    stderr: streamOf(""),
    exited: Promise.resolve(0),
    kill: () => {},
  }));
  try {
    await storeRawCredential("t/quote", "u", "x");
    expect(scripts[0]).toContain("Stella''s corner"); // doubled inside the literal
    expect(scripts[0]).not.toContain("Stella's corner"); // never a raw apostrophe
  } finally {
    restoreSpawn();
    process.env.APPDATA = prev;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("real DPAPI round-trip (windows only)", async () => {
  if (process.platform !== "win32") return;
  const dir = mkdtempSync(join(tmpdir(), "coalesce-cred-real-"));
  const prev = process.env.APPDATA;
  process.env.APPDATA = dir;
  const target = `coalesce-test-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  try {
    await storeRawCredential(target, "coalesce", "héllo → wörld ✓");
    expect(existsSync(join(dir, "coalesce", "creds", `${target.replace(/\//g, "_")}.bin`))).toBe(true);
    expect(await readRawCredential(target)).toBe("héllo → wörld ✓");
  } finally {
    process.env.APPDATA = prev;
    rmSync(dir, { recursive: true, force: true });
  }
});
