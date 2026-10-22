// CORS allow-list: allow-origin echoed only for known desktop/dev origins.

import { test, expect } from "bun:test";
import { initDb } from "../db/index";
import { startIpcServer } from "./server";

const start = () => {
  const db = initDb(":memory:");
  const server = startIpcServer(
    { panelUrl: "", serverUuid: "", ipcPort: 0, logLevel: "error", ipcToken: "t", devNoAuth: false },
    { db, shutdown: () => {} }
  );
  return { server, db };
};

test("allowlisted origin is echoed; unknown origin gets no allow-origin", async () => {
  const { server, db } = start();
  try {
    const base = `http://localhost:${server.port}`;
    const auth = { authorization: "Bearer t" };
    const good = await fetch(`${base}/health`, {
      headers: { ...auth, origin: "http://tauri.localhost" },
    });
    expect(good.headers.get("access-control-allow-origin")).toBe("http://tauri.localhost");
    expect(good.headers.get("vary")).toBe("Origin");
    const bad = await fetch(`${base}/health`, {
      headers: { ...auth, origin: "https://evil.example" },
    });
    expect(bad.headers.get("access-control-allow-origin")).toBeNull();
    expect(bad.status).toBe(200); // auth still passes; only browser CORS is withheld
  } finally {
    server.stop();
    db.close();
  }
});

test("preflight echoes allowlisted origin only", async () => {
  const { server, db } = start();
  try {
    const base = `http://localhost:${server.port}`;
    const good = await fetch(`${base}/servers`, {
      method: "OPTIONS",
      headers: { origin: "http://localhost:1420" },
    });
    expect(good.status).toBe(204);
    expect(good.headers.get("access-control-allow-origin")).toBe("http://localhost:1420");
    const bad = await fetch(`${base}/servers`, {
      method: "OPTIONS",
      headers: { origin: "https://evil.example" },
    });
    expect(bad.status).toBe(204);
    expect(bad.headers.get("access-control-allow-origin")).toBeNull();
  } finally {
    server.stop();
    db.close();
  }
});
