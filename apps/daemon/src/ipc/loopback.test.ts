// IPC binds loopback only — the desktop client is local; no unauthenticated LAN exposure.

import { test, expect } from "bun:test";
import { initDb } from "../db/index";
import { startIpcServer } from "./server";

test("ipc server binds loopback only", () => {
  const db = initDb(":memory:");
  const server = startIpcServer(
    { panelUrl: "", serverUuid: "", ipcPort: 0, logLevel: "error", ipcToken: "", devNoAuth: true },
    { db, shutdown: () => {} }
  );
  try {
    expect(server.hostname).toBe("127.0.0.1");
  } finally {
    server.stop();
    db.close();
  }
});
