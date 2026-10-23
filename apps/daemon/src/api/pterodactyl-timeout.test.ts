// I1 gate (.agents/docs/frozen-latency-plan.md): every panel fetch carries a
// per-request abort deadline; a hung panel call rejects instead of holding the
// turn - and its session lock - forever. Offline fetch stub: no panel, no keys.

import { test, expect } from "bun:test";
import { PterodactylClient, listClientServers, fetchPanelServers } from "./pterodactyl";

const realFetch = globalThis.fetch;
const realTimeout = AbortSignal.timeout;

type Cap = { signal?: AbortSignal; body?: unknown };

function stubFetch(store: Cap[], hang = false): void {
  globalThis.fetch = ((url: unknown, init?: RequestInit) => {
    store.push({ signal: init?.signal ?? undefined, body: init?.body });
    if (hang) {
      return new Promise((_res, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      });
    }
    return Promise.resolve(new Response("{}", { headers: { "content-type": "application/json" } }));
  }) as typeof fetch;
}

test("every panel fetch entry point carries a fresh abort signal", async () => {
  const caps: Cap[] = [];
  stubFetch(caps);
  try {
    const c = new PterodactylClient("http://panel.invalid", "ptlc_x");
    await c.listFiles("uuid", "/");
    await c.power("uuid", "restart");
    await listClientServers("http://panel.invalid", "ptlc_x");
    await fetchPanelServers("http://panel.invalid", "ptlc_x", "ptla_x");
    expect(caps.length).toBeGreaterThanOrEqual(4);
    for (const cap of caps) {
      expect(cap.signal).toBeInstanceOf(AbortSignal);
      expect(cap.signal?.aborted).toBe(false);
    }
    expect(new Set(caps.map((x) => x.signal)).size).toBe(caps.length); // fresh per request
    // Power action body key `signal` (the action) is untouched by the fetch signal.
    expect(String(caps[1].body)).toContain('"signal":"restart"');
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("a hung panel call rejects at its per-request deadline", async () => {
  // Shorten only the deadline length; the wiring under test is unchanged.
  (AbortSignal as { timeout: (ms: number) => AbortSignal }).timeout = (ms: number) =>
    realTimeout.call(AbortSignal, Math.min(ms, 50));
  const caps: Cap[] = [];
  stubFetch(caps, true);
  try {
    const c = new PterodactylClient("http://panel.invalid", "ptlc_x");
    await expect(c.listFiles("uuid")).rejects.toThrow("aborted");
  } finally {
    (AbortSignal as { timeout: (ms: number) => AbortSignal }).timeout = realTimeout;
    globalThis.fetch = realFetch;
  }
});

test("a caller-provided signal composes with the deadline", async () => {
  const caller = realTimeout.call(AbortSignal, 40);
  const caps: Cap[] = [];
  stubFetch(caps, true);
  try {
    const c = new PterodactylClient("http://panel.invalid", "ptlc_x");
    const req = (c as unknown as { req: (path: string, init?: RequestInit) => Promise<unknown> }).req.bind(c);
    await expect(req("/x", { signal: caller })).rejects.toThrow("aborted");
  } finally {
    globalThis.fetch = realFetch;
  }
});
