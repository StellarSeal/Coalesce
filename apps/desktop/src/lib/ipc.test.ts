import { afterEach, beforeEach, expect, test } from "bun:test";
import { connectAgentEvents, deleteAccessPoint, deleteServer, storeCredential, _setIpcTokenForTest } from "./ipc";

// No live sockets, credentials, or timers: drive the browser transport boundary.
class Socket {
  static OPEN = 1;
  static instances: Socket[] = [];
  readyState = 1;
  sent: string[] = [];
  onopen?: () => void;
  onclose?: () => void;
  onmessage?: (event: { data: string }) => void;
  constructor(public url: string) { Socket.instances.push(this); }
  send(text: string) { this.sent.push(text); }
  close() { this.readyState = 3; this.onclose?.(); }
  frame(data: unknown) { this.onmessage?.({ data: JSON.stringify(data) }); }
}
const originals = {
  window: Object.getOwnPropertyDescriptor(globalThis, "window"),
  WebSocket: globalThis.WebSocket, fetch: globalThis.fetch,
  setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout,
};
let timers: Map<number, { fn: () => void; delay: number }>;
let nextTimer: number;
let stop: (() => void) | undefined;
const flush = () => new Promise<void>(resolve => originals.setTimeout(resolve, 20));
beforeEach(() => {
  _setIpcTokenForTest("test-ipc-token");
  Socket.instances = [];
  timers = new Map(); nextTimer = 0;
  Object.defineProperty(globalThis, "window", { configurable: true, value: {
    __TAURI_INTERNALS__: { invoke: async () => "test-ipc-token" },
  } });
  globalThis.WebSocket = Socket as unknown as typeof WebSocket;
  globalThis.setTimeout = ((fn: () => void, delay: number) => {
    timers.set(++nextTimer, { fn, delay }); return nextTimer;
  }) as unknown as typeof setTimeout;
  globalThis.clearTimeout = ((id: number) => timers.delete(id)) as unknown as typeof clearTimeout;
});
afterEach(() => {
  _setIpcTokenForTest(null);
  stop?.(); stop = undefined;
  if (originals.window) Object.defineProperty(globalThis, "window", originals.window);
  else Reflect.deleteProperty(globalThis, "window");
  globalThis.WebSocket = originals.WebSocket;
  globalThis.fetch = originals.fetch;
  globalThis.setTimeout = originals.setTimeout;
  globalThis.clearTimeout = originals.clearTimeout;
});

test("agent socket authenticates first frame, deduplicates replay, detects gaps and restart", async () => {
  const seqs: number[] = []; let resyncs = 0;
  stop = connectAgentEvents(e => seqs.push(e.seq!), () => resyncs++);
  const first = Socket.instances[0];
  expect(first.url).toBe("ws://localhost:8787/agent");
  first.onopen?.(); await flush();
  expect(JSON.parse(first.sent[0])).toEqual({ type: "auth", token: "test-ipc-token", lastSeq: 0 });
  first.onmessage?.({ data: "not json" });
  first.frame({ epoch: 10 });
  first.frame({ type: "agent:iteration", seq: 1 });
  first.frame({ type: "agent:iteration", seq: 1 });
  first.frame({ type: "agent:iteration", seq: 3 });
  expect(seqs).toEqual([1, 3]); expect(resyncs).toBe(2);
  first.close();
  const [timerId, retry] = [...timers.entries()][0];
  expect(retry.delay).toBe(1000); timers.delete(timerId); retry.fn();
  const second = Socket.instances[1];
  second.onopen?.(); await flush();
  expect(JSON.parse(second.sent[0]).lastSeq).toBe(3);
  second.frame({ epoch: 10 }); // same process, watermark survives
  second.frame({ type: "agent:iteration", seq: 3 });
  second.frame({ type: "agent:iteration", seq: 4 });
  expect(seqs).toEqual([1, 3, 4]);
  second.frame({ epoch: 11 }); // new daemon resets its sequence space
  second.frame({ type: "agent:iteration", seq: 1 });
  expect(seqs).toEqual([1, 3, 4, 1]); expect(resyncs).toBe(3);
  stop(); stop = undefined;
  expect(second.readyState).toBe(3); expect(timers.size).toBe(0);
});

test("cleanup cancels retry and prevents a late auth send", async () => {
  stop = connectAgentEvents(() => {});
  const socket = Socket.instances[0];
  socket.onopen?.(); stop(); stop = undefined;
  await flush();
  expect(socket.sent).toEqual([]); expect(timers.size).toBe(0);
  stop = connectAgentEvents(() => {});
  Socket.instances[1].close();
  expect(timers.size).toBe(1);
  stop(); stop = undefined;
  expect(timers.size).toBe(0);
});

test("retry backoff caps at five seconds while daemon stays down", () => {
  stop = connectAgentEvents(() => {});
  const delays: number[] = [];
  for (let i = 0; i < 7; i++) {
    Socket.instances.at(-1)!.close();
    const [id, retry] = [...timers.entries()][0];
    delays.push(retry.delay); timers.delete(id); retry.fn();
  }
  expect(delays).toEqual([1000, 2000, 3000, 4000, 5000, 5000, 5000]);
});

test("deletions use bearer auth; empty success bodies parse; HTTP errors surface", async () => {
  const requests: { url: string; init?: RequestInit }[] = [];
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    requests.push({ url: String(url), init });
    return new Response(null, { status: 204 });
  }) as typeof fetch;
  expect(await deleteServer("server-id")).toBe(true);
  expect(await deleteAccessPoint(7)).toBe(true);
  await storeCredential("fake-ref", "fake-value");
  expect(requests.map(r => r.init?.method)).toEqual(["DELETE", "DELETE", "POST"]);
  expect(requests.map(r => new Headers(r.init?.headers).get("Authorization")))
    .toEqual(["Bearer test-ipc-token", "Bearer test-ipc-token", "Bearer test-ipc-token"]);
  globalThis.fetch = (async () => new Response("denied", { status: 401 })) as unknown as typeof fetch;
  await expect(deleteAccessPoint(7)).rejects.toThrow("401 denied");
});
