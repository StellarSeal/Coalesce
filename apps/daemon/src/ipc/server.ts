// HTTP + WebSocket IPC server for the Tauri desktop client.
// See .agents/docs/bun-daemon-stack.md §3 (Bun.serve, idleTimeout gotcha).

import type { Config } from "../config";
import type { Db } from "../db";
import { logger, onLog } from "../log";

export interface IpcDeps {
  db: Db;
  shutdown: (reason: string) => void;
}

export function startIpcServer(config: Config, deps: IpcDeps) {
  const server = Bun.serve({
    port: config.ipcPort,
    idleTimeout: 0, // default 10s would kill idle desktop connections
    routes: {
      "/health": () => Response.json({ ok: true }),
    },
    async fetch(req, srv) {
      const path = new URL(req.url).pathname;
      if (path === "/shutdown" && req.method === "POST") {
        deps.shutdown("ipc-request");
        return new Response(null, { status: 202 });
      }
      if (path === "/logs" && srv.upgrade(req)) return; // 101 sent
      return new Response("not found", { status: 404 });
    },
    websocket: {
      open(ws) {
        ws.subscribe("logs");
        ws.send(JSON.stringify({ ts: new Date().toISOString(), level: "info", msg: "log stream attached" }));
      },
      message(ws, msg) {
        // ponytail: inbound WS commands (task dispatch) land with Increment 3 agent loop.
        logger.debug("ws message ignored", { msg: String(msg) });
      },
    },
  });

  onLog((line) => server.publish("logs", line));
  logger.info("ipc server listening", { port: server.port });
  return server;
}
