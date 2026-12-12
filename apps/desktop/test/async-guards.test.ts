import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createRequestGuard } from "../src/lib/requestGuard";

describe("async request guards and socket stability", () => {
  test("createRequestGuard ignores stale responses after rapid switches or invalidation", () => {
    const guard = createRequestGuard();
    const r1 = guard.next();
    expect(guard.isCurrent(r1)).toBe(true);

    const r2 = guard.next();
    expect(guard.isCurrent(r1)).toBe(false);
    expect(guard.isCurrent(r2)).toBe(true);

    guard.invalidate();
    expect(guard.isCurrent(r2)).toBe(false);
  });

  test("createRequestGuard prevents delayed A from overwriting B in an A -> B -> A-completes race", async () => {
    const guard = createRequestGuard();
    let resolveA!: (v: string) => void;
    let resolveB!: (v: string) => void;
    const reqA = new Promise<string>((r) => { resolveA = r; });
    const reqB = new Promise<string>((r) => { resolveB = r; });

    let view = "";
    const pA = (async () => {
      const id = guard.next();
      const data = await reqA;
      if (guard.isCurrent(id)) view = data;
    })();
    const pB = (async () => {
      const id = guard.next();
      const data = await reqB;
      if (guard.isCurrent(id)) view = data;
    })();

    resolveB("server-B");
    await pB;
    expect(view).toBe("server-B");

    resolveA("server-A-stale");
    await pA;
    expect(view).toBe("server-B");
  });

  test("refreshServers has an empty dependency array so WS init is decoupled from server switches", () => {
    const appSrc = readFileSync(join(import.meta.dir, "../src/App.tsx"), "utf8");
    expect(appSrc).toContain("setActiveServer((cur) => cur ?? s[0] ?? null);");
    expect(appSrc).not.toContain("}, [activeServer]);");
  });

  test("connectLogs includes capped-backoff reconnect logic", () => {
    const ipcSrc = readFileSync(join(import.meta.dir, "../src/lib/ipc.ts"), "utf8");
    const logsSection = ipcSrc.slice(ipcSrc.indexOf("export function connectLogs"), ipcSrc.indexOf("export interface AgentEventPayload"));
    expect(logsSection).toContain("retryTimer = setTimeout(connect, Math.min(1000 * attempts, 5000));");
    expect(logsSection).toContain("if (retryTimer !== null) clearTimeout(retryTimer);");
  });
});
