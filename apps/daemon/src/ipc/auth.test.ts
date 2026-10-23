// IPC authentication gate: bearer token on HTTP, first-frame token on WS.
// No token configured = deny by default; only the explicit dev flag allows.

import { test, expect } from "bun:test";
import { initDb } from "../db/index";
import { startIpcServer } from "./server";

const start = (ipcToken: string, devNoAuth = false, wsAuthTimeoutMs?: number) => {
  const db = initDb(":memory:");
  const server = startIpcServer(
    { panelUrl: "", serverUuid: "", ipcPort: 0, logLevel: "error", ipcToken, devNoAuth, wsAuthTimeoutMs },
    { db, shutdown: () => {} }
  );
  return { server, db };
};

test("http rejects missing or wrong token, accepts correct one", async () => {
  const { server, db } = start("secret-token");
  try {
    const base = `http://localhost:${server.port}`;
    expect((await fetch(`${base}/health`)).status).toBe(401);
    expect(
      (await fetch(`${base}/health`, { headers: { authorization: "Bearer wrong" } })).status
    ).toBe(401);
    const ok = await fetch(`${base}/health`, {
      headers: { authorization: "Bearer secret-token" },
    });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ ok: true });
  } finally {
    server.stop();
    db.close();
  }
});

test("no token configured denies by default; dev flag allows explicitly", async () => {
  const denied = start("");
  try {
    expect((await fetch(`http://localhost:${denied.server.port}/health`)).status).toBe(401);
  } finally {
    denied.server.stop();
    denied.db.close();
  }
  const dev = start("", true);
  try {
    expect((await fetch(`http://localhost:${dev.server.port}/health`)).status).toBe(200);
  } finally {
    dev.server.stop();
    dev.db.close();
  }
});

test("preflight OPTIONS stays reachable without a token", async () => {
  const { server, db } = start("secret-token");
  try {
    const res = await fetch(`http://localhost:${server.port}/servers`, { method: "OPTIONS" });
    expect(res.status).toBe(204);
  } finally {
    server.stop();
    db.close();
  }
});

test("websocket closes on wrong first-frame token, attaches on correct one", async () => {
  const { server, db } = start("secret-token");
  try {
    const base = `ws://localhost:${server.port}/logs`;
    {
      const ws = new WebSocket(base);
      const closed = new Promise<boolean>((r) => {
        ws.onclose = () => r(true);
      });
      ws.onopen = () => ws.send(JSON.stringify({ type: "auth", token: "wrong" }));
      expect(await closed).toBe(true);
    }
    {
      const ws = new WebSocket(base);
      const attached = new Promise<boolean>((r) => {
        ws.onmessage = (ev) => r(String(ev.data).includes("attached"));
        ws.onclose = () => r(false);
      });
      ws.onopen = () => ws.send(JSON.stringify({ type: "auth", token: "secret-token" }));
      expect(await attached).toBe(true);
      ws.close();
    }
  } finally {
    server.stop();
    db.close();
  }
});

test("websocket closes when auth frame is not sent within deadline", async () => {
  const { server, db } = start("secret-token", false, 60);
  try {
    const base = `ws://localhost:${server.port}/logs`;
    const ws = new WebSocket(base);
    const closed = new Promise<boolean>((r) => {
      ws.onclose = () => r(true);
    });
    // Send nothing — socket must be closed by the deadline
    expect(await closed).toBe(true);
  } finally {
    server.stop();
    db.close();
  }
});
