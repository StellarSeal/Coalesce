import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { _setIpcTokenForTest } from "./lib/ipc";

const dom = new Window({
  url: "http://localhost:5173",
  settings: {
    disableCSSFileLoading: true,
    disableJavaScriptFileLoading: true,
    disableComputedStyleRendering: true,
  },
});

class MockSocket {
  static instances: MockSocket[] = [];
  static OPEN = 1;
  static CONNECTING = 0;
  static CLOSED = 3;
  readyState = 1;
  sent: string[] = [];
  onopen?: () => void;
  onclose?: () => void;
  onmessage?: (event: { data: string }) => void;
  constructor(public url: string) {
    MockSocket.instances.push(this);
  }
  send(text: string) {
    this.sent.push(text);
  }
  close() {
    this.readyState = 3;
    this.onclose?.();
  }
  frame(data: unknown) {
    this.onmessage?.({ data: JSON.stringify(data) });
  }
}

const saved = new Map<string, PropertyDescriptor | undefined>();
for (const [key, value] of Object.entries({
  window: dom,
  document: dom.document,
  navigator: dom.navigator,
  HTMLElement: dom.HTMLElement,
  IS_REACT_ACT_ENVIRONMENT: true,
  WebSocket: MockSocket,
})) {
  saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
}

const originalFetch = globalThis.fetch;
const fetchRequests: { url: string; method?: string; body?: string }[] = [];

/** Test hook: override the POST /sessions/:id/messages (send-turn) response. */
let sendHandler: (() => Promise<Response>) | null = null;

globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
  const urlStr = String(url);
  const method = init?.method ?? "GET";
  fetchRequests.push({ url: urlStr, method, body: init?.body ? String(init.body) : undefined });

  if (urlStr.endsWith("/health")) {
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  }
  if (urlStr.endsWith("/servers")) {
    return new Response(
      JSON.stringify({
        data: [
          { id: 1, name: "Survival Server", panelUrl: "http://panel", nodeId: 1, uuid: "srv-uuid-1", credentialsRef: "ref" },
        ],
      }),
      { status: 200 }
    );
  }
  if (urlStr.includes("/sessions?")) {
    return new Response(
      JSON.stringify({
        data: [
          { id: "sess-1", serverUuid: "srv-uuid-1", title: "Investigation", createdAt: "2026-10-23", updatedAt: "2026-10-23", compactedAt: null, contextTokens: 100 },
        ],
      }),
      { status: 200 }
    );
  }
  if (urlStr.includes("/sessions/sess-1/messages")) {
    if (method === "POST") {
      return sendHandler
        ? sendHandler()
        : new Response(JSON.stringify({ data: { reply: "ok", compacted: false } }), { status: 200 });
    }
    return new Response(
      JSON.stringify({
        data: [
          { id: 1, sessionId: "sess-1", role: "assistant", content: "Agent ready for tasks.", agentVisible: true, createdAt: "2026-10-23" },
        ],
      }),
      { status: 200 }
    );
  }
  if (urlStr.includes("/workspace/srv-uuid-1")) {
    return new Response(
      JSON.stringify({
        data: { setup_done: true, setup: { description: "MC Server" }, docs: [] },
      }),
      { status: 200 }
    );
  }
  if (urlStr.endsWith("/access-points")) {
    return new Response(
      JSON.stringify({
        data: [{ id: 1, name: "main", panelUrl: "http://panel", clientKeyRef: "ref", appKeyRef: null, createdAt: "" }],
      }),
      { status: 200 }
    );
  }
  if (urlStr.endsWith("/agents/detect")) {
    return new Response(JSON.stringify({ data: [] }), { status: 200 });
  }
  if (urlStr.endsWith("/agents/current")) {
    return new Response(JSON.stringify({ data: { id: null, model: null } }), { status: 200 });
  }
  if (urlStr.includes("/grant")) {
    return new Response(JSON.stringify({ data: { granted: true } }), { status: 200 });
  }
  if (urlStr.includes("/deny")) {
    return new Response(JSON.stringify({ data: { denied: true } }), { status: 200 });
  }

  return new Response(JSON.stringify({ data: {} }), { status: 200 });
}) as unknown as typeof fetch;

const { createRoot } = await import("react-dom/client");
const App = (await import("./App")).default;

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  _setIpcTokenForTest("test-token");
  MockSocket.instances = [];
  fetchRequests.length = 0;
  sendHandler = null;
  dom.HTMLElement.prototype.scrollIntoView = () => {};
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  _setIpcTokenForTest(null);
  await act(async () => root.unmount());
  host.remove();
});

afterAll(async () => {
  globalThis.fetch = originalFetch;
  await dom.happyDOM.abort();
  for (const [key, descriptor] of saved) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
});

const flush = () => new Promise<void>((r) => setTimeout(r, 40));

test("App renders server title, daemon online badge, and transcript messages", async () => {
  await act(async () => root.render(<App />));
  // Allow boot splash timer and async fetches to settle
  await act(async () => { await flush(); });

  expect(host.textContent).toContain("Survival Server");
  expect(host.textContent).toContain("Daemon Online");
  expect(host.textContent).toContain("Agent ready for tasks.");
});

test("App handles interactive approval: renders card, dispatches grant, and dismisses on resolve", async () => {
  await act(async () => root.render(<App />));
  await act(async () => { await flush(); });

  const agentWs = MockSocket.instances.find((s) => s.url.includes("/agent"));
  expect(agentWs).toBeDefined();

  // 1. Simulate agent event: approval_request
  await act(async () => {
    agentWs!.frame({
      type: "agent:approval_request",
      approvalId: "approval-test-99",
      serverUuid: "srv-uuid-1",
      runId: "run-99",
      tool: "write_file",
      argsPreview: '{"path":"server.properties"}',
      seq: 1,
    });
  });

  // Verify approval card is displayed in Transcript
  expect(host.querySelector(".approval-card")).not.toBeNull();
  expect(host.querySelector(".approval-card")!.textContent).toContain("write_file");
  expect(host.querySelector(".approval-card")!.textContent).toContain("srv-uuid-1");

  // 2. Click "Approve Call" button
  const approveBtn = host.querySelector<HTMLButtonElement>(".approval-btn.approve");
  expect(approveBtn).not.toBeNull();
  await act(async () => {
    approveBtn!.click();
    await flush();
  });

  // Verify grant request dispatched over IPC
  const grantReq = fetchRequests.find((r) => r.url.includes("/approvals/approval-test-99/grant"));
  expect(grantReq).toBeDefined();
  expect(grantReq!.method).toBe("POST");

  // 3. Simulate agent event: approval_resolved
  await act(async () => {
    agentWs!.frame({
      type: "agent:approval_resolved",
      approvalId: "approval-test-99",
      approved: true,
      seq: 2,
    });
  });

  // Verify card is dismissed
  expect(host.querySelector(".approval-card")).toBeNull();
});

test("mid-run reconnect: live text survives, next delta resumes, epoch restart resyncs", async () => {
  // Hold the send-turn open so the session stays busy across the reconnect.
  let releaseSend!: () => void;
  sendHandler = () =>
    new Promise(
      (res) =>
        (releaseSend = () =>
          res(new Response(JSON.stringify({ data: { reply: "done", compacted: false } }), { status: 200 })))
    );

  await act(async () => root.render(<App />));
  await act(async () => { await flush(); });

  // Select the session, type, send.
  const sessionItem = [...host.querySelectorAll(".sidebar-item")].find((el) =>
    el.textContent?.includes("Investigation")
  )!;
  expect(sessionItem).toBeDefined();
  await act(async () => { sessionItem.click(); await flush(); });

  const ta = host.querySelector<HTMLTextAreaElement>(".composer-input")!;
  const valueSetter = Object.getOwnPropertyDescriptor(dom.HTMLTextAreaElement.prototype, "value")!.set!;
  await act(async () => {
    valueSetter.call(ta, "stream a reply");
    ta.dispatchEvent(new dom.Event("input", { bubbles: true }));
  });
  const sendBtn = host.querySelector<HTMLButtonElement>(".composer-btn")!;
  await act(async () => { sendBtn.click(); await flush(); });

  const agentSockets = () => MockSocket.instances.filter((s) => s.url.includes("/agent"));
  // The init effect re-runs when refreshServers' identity changes (activeServer
  // set during boot) - earlier agent sockets are closed by cleanup; frame the
  // live subscription's socket (last one not closed by cleanup).
  const liveAgent = () =>
    MockSocket.instances.filter((s) => s.url.includes("/agent") && s.readyState !== 3).at(-1)!;
  const getMsgFetches = () =>
    fetchRequests.filter((r) => r.url.includes("/sessions/sess-1/messages") && (r.method ?? "GET") === "GET")
      .length;

  // 1. Attach ack (epoch 7) mid-turn: resync fires but is skipped while busy.
  const beforeAck = getMsgFetches();
  liveAgent().frame({ epoch: 7, msg: "agent stream attached" });
  await act(async () => { await flush(); });
  expect(getMsgFetches()).toBe(beforeAck); // mid-turn refetch skipped

  // 2. Live delta renders in the live bubble.
  liveAgent().frame({ type: "agent:text_delta", taskId: "sess-1", text: "Hello wor", seq: 1 });
  await act(async () => { await flush(); });
  expect(host.textContent).toContain("Hello wor");

  // 3. WS drop -> capped backoff reconnect (attempts=1 -> 1000ms).
  const dropped = liveAgent();
  dropped.close();
  await act(async () => { await new Promise((r) => setTimeout(r, 1100)); });
  const reconnected = liveAgent();
  expect(reconnected).not.toBe(dropped);

  // 4. Reconnect: auth carries the preserved watermark (lastSeq=1).
  await act(async () => { reconnected.onopen?.(); await flush(); });
  const auth = JSON.parse(reconnected.sent.find((s) => s.includes('"auth"')) ?? "{}");
  expect(auth.lastSeq).toBe(1);

  // 5. Same-epoch ack: no resync, no refetch.
  const beforeSameEpoch = getMsgFetches();
  reconnected.frame({ epoch: 7, msg: "agent stream attached" });
  await act(async () => { await flush(); });
  expect(getMsgFetches()).toBe(beforeSameEpoch);

  // 6. Next delta (cumulative text) resumes the live bubble - no freeze, no loss.
  reconnected.frame({ type: "agent:text_delta", taskId: "sess-1", text: "Hello world, full reply", seq: 2 });
  await act(async () => { await flush(); });
  expect(host.textContent).toContain("Hello world, full reply");

  // 7. Daemon restart (new epoch) mid-turn: watermark resets, resync skipped while busy.
  const beforeRestart = getMsgFetches();
  reconnected.frame({ epoch: 8, msg: "agent stream attached" });
  await act(async () => { await flush(); });
  expect(getMsgFetches()).toBe(beforeRestart); // still busy -> skipped
  reconnected.frame({ type: "agent:text_delta", taskId: "sess-1", text: "Hello world, full reply v2", seq: 1 });
  await act(async () => { await flush(); });
  expect(host.textContent).toContain("Hello world, full reply v2");

  // 8. Turn completes: busy flips off, canonical transcript replaces the live bubble.
  await act(async () => { releaseSend(); await flush(); });
  expect(host.textContent).not.toContain("Hello world, full reply v2");
  expect(host.textContent).toContain("Agent ready for tasks.");
});
