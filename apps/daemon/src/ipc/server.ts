// HTTP + WebSocket IPC server for the Tauri desktop client.
// See .agents/docs/bun-daemon-stack.md §3 (Bun.serve, idleTimeout gotcha).

import type { Config } from "../config";
import type { Db } from "../db";
import { logger, onLog } from "../log";
import { onAgentEvent } from "../agent/events";
import { listServers, getServer, upsertServer, deleteServer, getWorkspace } from "../db/queries";
import { listSessions, createSession, deleteSessions, getSession, listMessages, addMessage, touchSession } from "../db/queries";
import { listAccessPoints, addAccessPoint, deleteAccessPoint, getSetting, setSetting } from "../db/queries";
import { runAgent, buildAgentContext, providerStatus, checkProviderConnection } from "../agent";
import { buildCliContextPrefix } from "../agent/policy";
import { storeSecret, getSecret } from "../security/secrets";
import { fetchPanelServers } from "../api/pterodactyl";
import { detectAgents, runCliAgent, AGENT_CLIS, listAgentModels } from "../agent/detect";
import { runSessionTurn, compactSession } from "../session";
import type { AgentTask } from "@coalesce/shared";
import { ensureWorkspace, openWorkspace, readSetup, writeSetup, listDocs, readDoc, writeDoc, setSetupDone } from "../workspace";


// CORS: desktop webview (tauri://localhost) and dev browser (:1420) are
// cross-origin to the daemon — every response carries the allow-list.
const CORS: Record<string, string> = {
  "access-control-allow-origin": "*",
  "access-control-allow-headers": "content-type, authorization",
  "access-control-allow-methods": "GET, POST, PUT, DELETE, OPTIONS",
};

const json = (data: unknown, status = 200): Response =>
  Response.json(data, { status, headers: CORS });

export interface IpcDeps {
  db: Db;
  shutdown: (reason: string) => void;
}

export function startIpcServer(config: Config, deps: IpcDeps) {
  /** Post-auth (or dev-mode) stream attach: subscribe + confirm line. */
  const attachStream = (ws: {
    subscribe: (channel: string) => void;
    send: (data: string) => void;
    data: unknown;
  }): void => {
    const channel = (ws.data as unknown as { channel?: string }).channel === "agent" ? "agent" : "logs";
    ws.subscribe(channel);
    ws.send(JSON.stringify({ ts: new Date().toISOString(), level: "info", msg: `${channel} stream attached` }));
  };

  // --- IPC authentication: app-owned bearer token from the Tauri bootstrap ---
  // No token configured: only the explicit dev flag allows traffic; default is deny.
  const unauthorized = (): Response =>
    json({ error: "unauthorized — missing or invalid IPC token" }, 401);

  const httpAuthorized = (req: Request): boolean => {
    if (!config.ipcToken) return config.devNoAuth;
    return (req.headers.get("authorization") ?? "") === `Bearer ${config.ipcToken}`;
  };

  /** Wrap every route handler (and method map) with the auth check. Generic
   * identity signature keeps Bun's contextual route typing for the literal. */
  const withAuth = <T extends object>(routes: T): T => {
    const wrap = (h: unknown): unknown =>
      typeof h === "function"
        ? async (req: Request) =>
            httpAuthorized(req) ? await (h as (r: Request) => unknown)(req) : unauthorized()
        : typeof h === "object" && h !== null
          ? Object.fromEntries(Object.entries(h).map(([m, hh]) => [m, wrap(hh)]))
          : h;
    return Object.fromEntries(Object.entries(routes).map(([p, h]) => [p, wrap(h)])) as T;
  };

  if (!config.ipcToken) {
    logger.warn(
      config.devNoAuth
        ? "ipc auth disabled — unauthenticated development mode"
        : "ipc token not set — all requests will be rejected"
    );
  }
  // Minimal local route shape: keeps handler params typed without depending on
  // Bun's generated route generics (not exported in this bun-types version).
  type RouteReq = Request & { params: Record<string, string> };
  type RouteHandler = (req: RouteReq) => unknown;
  type RouteTable = Record<string, RouteHandler | Partial<Record<string, RouteHandler>>>;
  const routes: RouteTable = {
      "/health": () => json({ ok: true }),
      "/servers": {
        GET: () => json({ data: listServers(deps.db) }),
        POST: async (req) => {
          const body = await req.json().catch(() => null);
          const bad = (msg: string) => json({ error: msg }, 400);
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
          return json({ data: profile }, 201);
        },
      },
      "/tasks": {
        POST: async (req) => {
          const body = await req.json().catch(() => null);
          if (!body || typeof body.prompt !== "string" || !body.prompt) {
            return json({ error: "prompt required" }, 400);
          }
          // No implicit configured fallback: dispatch without an explicit,
          // existing target is rejected — the caller must select a server.
          const serverUuid = typeof body.serverUuid === "string" ? body.serverUuid : "";
          if (!serverUuid) return json({ error: "serverUuid required — select a server" }, 400);
          if (!getServer(deps.db, serverUuid)) {
            return json({ error: `no server profile for uuid ${serverUuid}` }, 400);
          }
          const task: AgentTask = {
            id: crypto.randomUUID(),
            serverUuid,
            prompt: body.prompt,
            confirmDestructive: body.confirmDestructive === true,
            createdAt: new Date().toISOString(),
          };
          // Fire-and-forget; progress via /logs WS stream, outcome via execution_logs.
          void runAgent(deps.db, task).catch((e) =>
            logger.error("agent task failed", { id: task.id, error: String(e) })
          );
          return json({ data: { id: task.id } }, 202);
        },
      },
      // --- Act 2: onboarding — provider, credentials, Pterodactyl, access points ---
      "/agents/detect": {
        GET: () => json({ data: detectAgents() }),
      },
      "/agents/select": {
        POST: async (req) => {
          const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
          const id = typeof body?.id === "string" ? body.id : "";
          if (!AGENT_CLIS.some((a) => a.id === id)) {
            return json({ error: `unknown agent cli: ${id}` }, 400);
          }
          setSetting(deps.db, "agent.cli", id);
          if (typeof body?.model === "string") setSetting(deps.db, "agent.model", body.model);
          return json({ data: { ok: true } }, 201);
        },
      },
      "/agents/current": {
        GET: () =>
          json({
            data: {
              id: getSetting(deps.db, "agent.cli"),
              model: getSetting(deps.db, "agent.model"),
            },
          }),
      },
      "/agents/models": {
        GET: async (req) => {
          const id = new URL(req.url).searchParams.get("id") ?? "";
          try {
            return json({ data: { models: await listAgentModels(id) } });
          } catch (e) {
            return json({ error: e instanceof Error ? e.message : String(e) }, 400);
          }
        },
      },
      "/provider/status": {
        GET: async () => json({ data: await providerStatus(deps.db) }),
      },
      "/provider/check": {
        POST: async (req) => {
          const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
          const r = await checkProviderConnection(deps.db, {
            apiKey: typeof body?.apiKey === "string" ? body.apiKey : undefined,
            model: typeof body?.model === "string" ? body.model : undefined,
            baseUrl: typeof body?.baseUrl === "string" ? body.baseUrl : undefined,
          });
          return json({ data: r });
        },
      },
      "/provider/config": {
        POST: async (req) => {
          const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
          const bad = (msg: string) => json({ error: msg }, 400);
          if (!body || typeof body.provider !== "string" || !body.provider) return bad("provider required");
          if (typeof body.apiKey !== "string" || !body.apiKey) return bad("apiKey required");
          if (typeof body.model !== "string" || !body.model) return bad("model required");
          await storeSecret("llm/api-key", body.apiKey);
          setSetting(deps.db, "llm.provider", body.provider);
          setSetting(deps.db, "llm.model", body.model);
          setSetting(deps.db, "llm.base-url", typeof body.baseUrl === "string" ? body.baseUrl : "");
          return json({ data: await providerStatus(deps.db) }, 201);
        },
      },
      "/credentials": {
        POST: async (req) => {
          const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
          if (
            !body ||
            typeof body.ref !== "string" ||
            !body.ref ||
            typeof body.secret !== "string" ||
            !body.secret
          ) {
            return json({ error: "ref and secret required" }, 400);
          }
          try {
            await storeSecret(body.ref, body.secret);
            return new Response(null, { status: 201, headers: CORS });
          } catch (e) {
            return json({ error: e instanceof Error ? e.message : String(e) }, 400);
          }
        },
      },
      "/pterodactyl/connect": {
        POST: async (req) => {
          const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
          const panelUrl =
            typeof body?.panelUrl === "string" ? body.panelUrl.replace(/\/+$/, "") : "";
          if (!/^https?:\/\//.test(panelUrl)) {
            return json({ error: "panelUrl must be http(s)" }, 400);
          }
          if (typeof body?.clientKeyRef !== "string" || !body.clientKeyRef) {
            return json({ error: "clientKeyRef required" }, 400);
          }
          try {
            const clientKey = await getSecret(body.clientKeyRef);
            let appKey: string | undefined;
            if (typeof body.appKeyRef === "string" && body.appKeyRef) {
              try {
                appKey = await getSecret(body.appKeyRef);
              } catch {
                appKey = undefined; // bad app key must not block client listing
              }
            }
            const r = await fetchPanelServers(panelUrl, clientKey, appKey);
            return json({ data: r });
          } catch (e) {
            return json({ error: e instanceof Error ? e.message : String(e) }, 400);
          }
        },
      },
      "/access-points": {
        GET: () => json({ data: listAccessPoints(deps.db) }),
        POST: async (req) => {
          const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
          const bad = (msg: string) => json({ error: msg }, 400);
          if (!body || typeof body.name !== "string" || !body.name) return bad("name required");
          if (typeof body.panelUrl !== "string" || !/^https?:\/\//.test(body.panelUrl)) {
            return bad("panelUrl must be http(s)");
          }
          if (typeof body.clientKeyRef !== "string" || !body.clientKeyRef) {
            return bad("clientKeyRef required");
          }
          const ap = addAccessPoint(deps.db, {
            name: body.name,
            panelUrl: body.panelUrl.replace(/\/+$/, ""),
            clientKeyRef: body.clientKeyRef,
            appKeyRef:
              typeof body.appKeyRef === "string" && body.appKeyRef ? body.appKeyRef : null,
          });
          return json({ data: ap }, 201);
        },
      },
      "/access-points/:id": {
        DELETE: (req) =>
          deleteAccessPoint(deps.db, Number(req.params.id))
            ? new Response(null, { status: 204, headers: CORS })
            : new Response(null, { status: 404, headers: CORS }),
      },
      "/sessions": {
        GET: (req) => {
          const server = new URL(req.url).searchParams.get("server");
          return json({ data: server ? listSessions(deps.db, server) : [] });
        },
        POST: async (req) => {
          const body = await req.json().catch(() => null);
          if (!body || typeof body.serverUuid !== "string" || !body.serverUuid) {
            return json({ error: "serverUuid required" }, 400);
          }
          const s = createSession(deps.db, body.serverUuid, typeof body.title === "string" ? body.title : undefined);
          return json({ data: s }, 201);
        },
        DELETE: async (req) => {
          const body = await req.json().catch(() => null);
          const ids = Array.isArray(body?.ids)
            ? (body.ids as unknown[]).filter((x): x is string => typeof x === "string")
            : [];
          return json({ data: { deleted: deleteSessions(deps.db, ids) } });
        },
      },
      "/sessions/:id/messages": {
        GET: (req) => json({ data: listMessages(deps.db, req.params.id) }),
        POST: async (req) => {
          const body = await req.json().catch(() => null);
          if (!body || typeof body.content !== "string" || !body.content) {
            return json({ error: "content required" }, 400);
          }
          const session = getSession(deps.db, req.params.id);
          if (!session) return new Response(null, { status: 404, headers: CORS });
          const cli = getSetting(deps.db, "agent.cli");
          if (cli) {
            // CLI agent mode: the installed agent (own keys, own tool loop, coalesce
            // MCP for Pterodactyl) executes the turn; we mirror prompt + reply.
            // Target must exist before any process work; policy prefix is guidance.
            if (!getServer(deps.db, session.serverUuid)) {
              return json({ error: `no server profile for uuid ${session.serverUuid}` }, 404);
            }
            const wsRow = getWorkspace(deps.db, session.serverUuid);
            const setup = wsRow ? readSetup(openWorkspace(wsRow.path)) : {};
            const prompt = `${buildCliContextPrefix(session.serverUuid, setup)}\n\n[Task]\n${body.content}`;
            addMessage(deps.db, session.id, "user", body.content);
            const reply = await runCliAgent(cli, prompt, getSetting(deps.db, "agent.model") || undefined);
            addMessage(deps.db, session.id, "assistant", reply);
            touchSession(deps.db, session.id);
            return json({ data: { reply, compacted: false } });
          }
          let built: Awaited<ReturnType<typeof buildAgentContext>>;
          try {
            built = await buildAgentContext(
              deps.db,
              session.serverUuid,
              body.confirmDestructive === true
            );
          } catch (e) {
            // Missing profile / unconfigured provider: explicit rejection, no turn.
            return json({ error: e instanceof Error ? e.message : String(e) }, 400);
          }
          const { provider, ctx } = built;
          const result = await runSessionTurn(
            { db: deps.db, provider, ctx, sessionId: session.id },
            body.content
          );
          return json({ data: result });
        },
      },
      "/sessions/:id/compact": {
        POST: async (req) => {
          const session = getSession(deps.db, req.params.id);
          if (!session) return new Response(null, { status: 404, headers: CORS });
          const { provider, ctx } = await buildAgentContext(deps.db, session.serverUuid, false);
          const summary = await compactSession(
            { db: deps.db, provider, ctx, sessionId: session.id },
            true
          );
          return json({ data: { summary } });
        },
      },
      "/workspace/:uuid": {
        GET: (req) => {
          const row = getWorkspace(deps.db, req.params.uuid);
          if (!row) return json({ data: { setup_done: false, setup: {}, docs: [] } });
          const ws = openWorkspace(row.path);
          return json({
            data: { setup_done: row.setupDone, setup: readSetup(ws), docs: listDocs(ws) },
          });
        },
        POST: async (req) => {
          const body = await req.json().catch(() => null);
          if (!body || typeof body !== "object") return json({ error: "body required" }, 400);
          const setup: Record<string, string> = {};
          for (const k of ["description", "context", "conventions"]) {
            const v = (body as Record<string, unknown>)[k];
            if (typeof v === "string") setup[k] = v;
          }
          const ws = ensureWorkspace(deps.db, req.params.uuid);
          writeSetup(ws, setup);
          setSetupDone(deps.db, req.params.uuid);
          return json({ data: { ok: true } });
        },
      },
      "/workspace/:uuid/docs": {
        GET: (req) => {
          const row = getWorkspace(deps.db, req.params.uuid);
          if (!row) return new Response(null, { status: 404, headers: CORS });
          const ws = openWorkspace(row.path);
          const name = new URL(req.url).searchParams.get("name");
          if (name) {
            const content = readDoc(ws, name);
            return content ? json({ data: { name, content } }) : new Response(null, { status: 404, headers: CORS });
          }
          return json({ data: { docs: listDocs(ws) } });
        },
        POST: async (req) => {
          const body = await req.json().catch(() => null);
          if (!body || typeof body.name !== "string" || typeof body.content !== "string") {
            return json({ error: "name and content required" }, 400);
          }
          const row = getWorkspace(deps.db, req.params.uuid);
          if (!row) return new Response(null, { status: 404, headers: CORS });
          const ws = openWorkspace(row.path);
          const name = writeDoc(ws, body.name, body.content);
          return json({ data: { name } }, 201);
        },
      },
      "/servers/:uuid": {
        GET: (req) => {
          const profile = getServer(deps.db, req.params.uuid);
          return profile ? json({ data: profile }) : new Response(null, { status: 404, headers: CORS });
        },
        DELETE: (req) =>
          deleteServer(deps.db, req.params.uuid)
            ? new Response(null, { status: 204, headers: CORS })
            : new Response(null, { status: 404, headers: CORS }),
      },
  };
  const server = Bun.serve({
    hostname: "127.0.0.1", // loopback only — desktop/Tauri is local; no unauthenticated LAN exposure
    port: config.ipcPort,
    idleTimeout: 0, // default 10s would kill idle desktop connections
    routes: withAuth(routes) as never,
    async fetch(req, srv) {
      const path = new URL(req.url).pathname;
      // Preflight carries no credentials and returns no data — exempt.
      if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
      if (path === "/shutdown" && req.method === "POST") {
        if (!httpAuthorized(req)) return unauthorized();
        deps.shutdown("ipc-request");
        return new Response(null, { status: 202, headers: CORS });
      }
      if (path === "/logs" && srv.upgrade(req, { data: { channel: "logs" } as never })) return; // 101 sent
      if (path === "/agent" && srv.upgrade(req, { data: { channel: "agent" } as never })) return; // 101 sent
      return new Response("not found", { status: 404, headers: CORS });
    },
    websocket: {
      // Browser WebSocket cannot set Authorization headers: authenticate the
      // first frame. No subscription, no data, until it succeeds; deadline closes.
      open(ws) {
        const data = ws.data as unknown as { channel?: string; authTimer?: ReturnType<typeof setTimeout> };
        data.channel = data.channel === "agent" ? "agent" : "logs";
        if (!config.ipcToken) {
          if (config.devNoAuth) attachStream(ws);
          else ws.close();
          return;
        }
        data.authTimer = setTimeout(() => ws.close(), 5000);
      },
      message(ws, msg) {
        const data = ws.data as unknown as { channel?: string; authTimer?: ReturnType<typeof setTimeout> };
        if (data.authTimer !== undefined) {
          const raw = typeof msg === "string" ? msg : String((msg as unknown as { data?: unknown }).data ?? msg);
          let ok = false;
          try {
            const p = JSON.parse(raw) as { type?: string; token?: string };
            ok = p.type === "auth" && p.token === config.ipcToken;
          } catch {
            ok = raw === config.ipcToken;
          }
          if (!ok) {
            ws.close();
            return;
          }
          clearTimeout(data.authTimer);
          data.authTimer = undefined;
          attachStream(ws);
          return;
        }
        // ponytail: inbound WS commands (task dispatch) land with a later agent-loop change.
        logger.debug("ws message ignored", { msg: String(msg) });
      },
      close(ws) {
        const data = ws.data as unknown as { authTimer?: ReturnType<typeof setTimeout> };
        if (data.authTimer !== undefined) clearTimeout(data.authTimer);
      },
    },
  });

  onLog((line) => server.publish("logs", line));
  onAgentEvent((e) => server.publish("agent", JSON.stringify(e)));
  logger.info("ipc server listening", { port: server.port });
  return server;
}
