// HTTP + WebSocket IPC server for the Tauri desktop client.
// See .agents/docs/bun-daemon-stack.md §3 (Bun.serve, idleTimeout gotcha).

import type { Config } from "../config";
import type { Db } from "../db";
import { logger, onLog } from "../log";
import { onAgentEvent } from "../agent/events";
import { listServers, getServer, upsertServer, deleteServer, getWorkspace } from "../db/queries";
import { listSessions, createSession, deleteSessions, getSession, listMessages } from "../db/queries";
import { runAgent, buildAgentContext } from "../agent";
import { runSessionTurn, compactSession } from "../session";
import type { AgentTask } from "@coalesce/shared";
import { ensureWorkspace, openWorkspace, readSetup, writeSetup, listDocs, readDoc, writeDoc, setSetupDone } from "../workspace";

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
      "/servers": {
        GET: () => Response.json({ data: listServers(deps.db) }),
        POST: async (req) => {
          const body = await req.json().catch(() => null);
          const bad = (msg: string) => Response.json({ error: msg }, { status: 400 });
          if (!body || typeof body !== "object") return bad("body must be JSON object");
          const { name, panelUrl, uuid, credentialsRef } = body as Record<string, unknown>;
          if (typeof name !== "string" || !name) return bad("name required");
          if (typeof panelUrl !== "string" || !/^https?:\/\//.test(panelUrl)) return bad("panelUrl must be http(s)");
          if (typeof uuid !== "string" || !uuid) return bad("uuid required");
          if (typeof credentialsRef !== "string" || !credentialsRef) return bad("credentialsRef required");
          const profile = upsertServer(deps.db, {
            name, panelUrl, uuid, credentialsRef,
            nodeId: typeof body.nodeId === "number" ? body.nodeId : null,
          });
          return Response.json({ data: profile }, { status: 201 });
        },
      },
      "/tasks": {
        POST: async (req) => {
          const body = await req.json().catch(() => null);
          if (!body || typeof body.prompt !== "string" || !body.prompt) {
            return Response.json({ error: "prompt required" }, { status: 400 });
          }
          const task: AgentTask = {
            id: crypto.randomUUID(),
            serverUuid: typeof body.serverUuid === "string" ? body.serverUuid : config.serverUuid,
            prompt: body.prompt,
            confirmDestructive: body.confirmDestructive === true,
            createdAt: new Date().toISOString(),
          };
          // Fire-and-forget; progress via /logs WS stream, outcome via execution_logs.
          void runAgent(deps.db, task).catch((e) =>
            logger.error("agent task failed", { id: task.id, error: String(e) })
          );
          return Response.json({ data: { id: task.id } }, { status: 202 });
        },
      },
      "/sessions": {
        GET: (req) => {
          const server = new URL(req.url).searchParams.get("server");
          return Response.json({ data: server ? listSessions(deps.db, server) : [] });
        },
        POST: async (req) => {
          const body = await req.json().catch(() => null);
          if (!body || typeof body.serverUuid !== "string" || !body.serverUuid) {
            return Response.json({ error: "serverUuid required" }, { status: 400 });
          }
          const s = createSession(deps.db, body.serverUuid, typeof body.title === "string" ? body.title : undefined);
          return Response.json({ data: s }, { status: 201 });
        },
        DELETE: async (req) => {
          const body = await req.json().catch(() => null);
          const ids = Array.isArray(body?.ids)
            ? (body.ids as unknown[]).filter((x): x is string => typeof x === "string")
            : [];
          return Response.json({ data: { deleted: deleteSessions(deps.db, ids) } });
        },
      },
      "/sessions/:id/messages": {
        GET: (req) => Response.json({ data: listMessages(deps.db, req.params.id) }),
        POST: async (req) => {
          const body = await req.json().catch(() => null);
          if (!body || typeof body.content !== "string" || !body.content) {
            return Response.json({ error: "content required" }, { status: 400 });
          }
          const session = getSession(deps.db, req.params.id);
          if (!session) return new Response(null, { status: 404 });
          const { provider, ctx } = buildAgentContext(
            deps.db,
            session.serverUuid,
            body.confirmDestructive === true
          );
          const result = await runSessionTurn(
            { db: deps.db, provider, ctx, sessionId: session.id },
            body.content
          );
          return Response.json({ data: result });
        },
      },
      "/sessions/:id/compact": {
        POST: async (req) => {
          const session = getSession(deps.db, req.params.id);
          if (!session) return new Response(null, { status: 404 });
          const { provider, ctx } = buildAgentContext(deps.db, session.serverUuid, false);
          const summary = await compactSession(
            { db: deps.db, provider, ctx, sessionId: session.id },
            true
          );
          return Response.json({ data: { summary } });
        },
      },
      "/workspace/:uuid": {
        GET: (req) => {
          const row = getWorkspace(deps.db, req.params.uuid);
          if (!row) return Response.json({ data: { setup_done: false, setup: {}, docs: [] } });
          const ws = openWorkspace(row.path);
          return Response.json({
            data: { setup_done: row.setupDone, setup: readSetup(ws), docs: listDocs(ws) },
          });
        },
        POST: async (req) => {
          const body = await req.json().catch(() => null);
          if (!body || typeof body !== "object") return Response.json({ error: "body required" }, { status: 400 });
          const setup: Record<string, string> = {};
          for (const k of ["description", "context", "conventions"]) {
            const v = (body as Record<string, unknown>)[k];
            if (typeof v === "string") setup[k] = v;
          }
          const ws = ensureWorkspace(deps.db, req.params.uuid);
          writeSetup(ws, setup);
          setSetupDone(deps.db, req.params.uuid);
          return Response.json({ data: { ok: true } });
        },
      },
      "/workspace/:uuid/docs": {
        GET: (req) => {
          const row = getWorkspace(deps.db, req.params.uuid);
          if (!row) return new Response(null, { status: 404 });
          const ws = openWorkspace(row.path);
          const name = new URL(req.url).searchParams.get("name");
          if (name) {
            const content = readDoc(ws, name);
            return content ? Response.json({ data: { name, content } }) : new Response(null, { status: 404 });
          }
          return Response.json({ data: { docs: listDocs(ws) } });
        },
        POST: async (req) => {
          const body = await req.json().catch(() => null);
          if (!body || typeof body.name !== "string" || typeof body.content !== "string") {
            return Response.json({ error: "name and content required" }, { status: 400 });
          }
          const row = getWorkspace(deps.db, req.params.uuid);
          if (!row) return new Response(null, { status: 404 });
          const ws = openWorkspace(row.path);
          const name = writeDoc(ws, body.name, body.content);
          return Response.json({ data: { name } }, { status: 201 });
        },
      },
      "/servers/:uuid": {
        GET: (req) => {
          const profile = getServer(deps.db, req.params.uuid);
          return profile ? Response.json({ data: profile }) : new Response(null, { status: 404 });
        },
        DELETE: (req) =>
          deleteServer(deps.db, req.params.uuid)
            ? new Response(null, { status: 204 })
            : new Response(null, { status: 404 }),
      },
    },
    async fetch(req, srv) {
      const path = new URL(req.url).pathname;
      if (path === "/shutdown" && req.method === "POST") {
        deps.shutdown("ipc-request");
        return new Response(null, { status: 202 });
      }
      if (path === "/logs" && srv.upgrade(req)) return; // 101 sent
      if (path === "/agent" && srv.upgrade(req, { data: { channel: "agent" } as never })) return; // 101 sent
      return new Response("not found", { status: 404 });
    },
    websocket: {
      open(ws) {
        const channel = (ws.data as unknown as { channel?: string }).channel === "agent" ? "agent" : "logs";
        ws.subscribe(channel);
        ws.send(JSON.stringify({ ts: new Date().toISOString(), level: "info", msg: `${channel} stream attached` }));
      },
      message(ws, msg) {
        // ponytail: inbound WS commands (task dispatch) land with Increment 3 agent loop.
        logger.debug("ws message ignored", { msg: String(msg) });
      },
    },
  });

  onLog((line) => server.publish("logs", line));
  onAgentEvent((e) => server.publish("agent", JSON.stringify(e)));
  logger.info("ipc server listening", { port: server.port });
  return server;
}
