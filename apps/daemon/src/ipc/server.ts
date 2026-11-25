// HTTP + WebSocket IPC server for the Tauri desktop client.
// See .agents/docs/bun-daemon-stack.md §3 (Bun.serve, idleTimeout gotcha).

import type { Config } from "../config";
import type { Db } from "../db";
import { logger, onLog } from "../log";
import { onAgentEvent, replaySince, eventEpoch, emitAgentEvent } from "../agent/events";
import { listServers, getServer, upsertServer, deleteServer, getWorkspace } from "../db/queries";
import { listSessions, createSession, deleteSessions, getSession, listMessages, addMessage, touchSession } from "../db/queries";
import { setSessionTitle, setSessionPinned, getContextSettings, setContextSettings } from "../db/queries";
import { getAgentLink, setAgentLink } from "../db/queries";
import { sessionArgs, resolveRef, deleteBackendSession, backendSessionExists } from "../agent/cli-session";
import { warmupCli, warmupState } from "../agent/warmup";
import { listAccessPoints, addAccessPoint, deleteAccessPoint, getSetting, setSetting } from "../db/queries";
import { runAgent, buildAgentContext, providerStatus, checkProviderConnection } from "../agent";
import { buildSessionSystemPrompt, updateContextTokens, maybeAutoTitle } from "../session/index";
import { buildCliContextPrefix } from "../agent/policy";
import { turnBoundary } from "../agent/boundary";
import { handleMcpApproval, issueTurnToken, revokeTurnToken } from "../agent/mcp-approval";
import { storeSecret, getSecret } from "../security/secrets";
import { fetchPanelServers } from "../api/pterodactyl";
import { detectAgents, refreshAgents, runCliAgent, AGENT_CLIS, listAgentModels } from "../agent/detect";
import { runSessionTurn, compactSession, withSessionLock, withSessionLocks, withServerDeletion, isServerDeleting, SessionBusyError } from "../session";
import { stopSessionTurn, beginSessionTurn, endSessionTurn, wasStopped } from "../session/abort";
import {
  listPendingApprovals,
  recordApproval,
  grantPendingApproval,
  denyPendingApproval,
} from "../agent/approval";
import type { AgentModelsResponse, AgentTask } from "@coalesce/shared";
import { ensureChatDirectory, ensureWorkspace, openWorkspace, readSetup, writeSetup, listDocs, readDoc, writeDoc, setSetupDone } from "../workspace";


// CORS: allow-list the desktop webview + dev server origins; allow-origin is
// echoed per request, never wildcard. Auth is the real boundary — this only
// stops cross-origin browser reads from pages that hold no token.
const CORS_BASE: Record<string, string> = {
  "access-control-allow-headers": "content-type, authorization",
  "access-control-allow-methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
};
const CORS_ORIGINS = new Set([
  "http://tauri.localhost", // Tauri webview (Windows)
  "https://tauri.localhost",
  "tauri://localhost", // Tauri webview (macOS/Linux)
  "http://localhost:1420", // Vite dev server
  "http://127.0.0.1:1420",
]);
const corsHeaders = (req: Request): Record<string, string> => {
  const origin = req.headers.get("origin") ?? "";
  return CORS_ORIGINS.has(origin)
    ? { ...CORS_BASE, "access-control-allow-origin": origin, vary: "Origin" }
    : CORS_BASE;
};

/** Attach allow-listed CORS headers to a response (mutates + returns it). */
const withCors = (req: Request, res: Response): Response => {
  for (const [k, v] of Object.entries(corsHeaders(req))) res.headers.set(k, v);
  return res;
};

const json = (data: unknown, status = 200): Response => Response.json(data, { status });

export interface IpcDeps {
  db: Db;
  shutdown: (reason: string) => void;
  cli?: { resolveRef: typeof resolveRef; deleteBackendSession: typeof deleteBackendSession; backendSessionExists: typeof backendSessionExists; runCliAgent: typeof runCliAgent };
}

export function startIpcServer(config: Config, deps: IpcDeps) {
  const cliBackend = deps.cli ?? { resolveRef, deleteBackendSession, backendSessionExists, runCliAgent };
  const purgeBackends = async (ids: string[]) => {
    for (const id of ids) {
      const link = getAgentLink(deps.db, id);
      if (!link) continue;
      const session = getSession(deps.db, id)!;
      const cwd = ensureChatDirectory(ensureWorkspace(deps.db, session.serverUuid), id);
      const ref = link.ref ?? await cliBackend.resolveRef(link.cli, id, cwd);
      if (ref) await cliBackend.deleteBackendSession(link.cli, ref, cwd);
    }
  };
  const deletionError = (e: unknown) => json({ error: e instanceof Error ? e.message : String(e) }, e instanceof SessionBusyError ? 409 : 502);
  /** Post-auth (or dev-mode) stream attach: subscribe + confirm line. */
  const attachStream = (ws: {
    subscribe: (channel: string) => void;
    send: (data: string) => void;
    data: unknown;
  }): void => {
    const channel = (ws.data as unknown as { channel?: string }).channel === "agent" ? "agent" : "logs";
    ws.subscribe(channel);
    ws.send(JSON.stringify({ ts: new Date().toISOString(), level: "info", msg: `${channel} stream attached`, epoch: eventEpoch }));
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
        ? async (req: Request) => {
            // Preflight is auth-exempt (P4): no credentials, no data — just CORS
            // capability. A 401 here blocks the browser actual request in prod.
            if (req.method === 'OPTIONS') return withCors(req, new Response(null, { status: 204 }));
            if (!httpAuthorized(req)) return withCors(req, unauthorized());
            const res = await (h as (r: Request) => unknown)(req);
            return res instanceof Response ? withCors(req, res) : res;
          }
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
        GET: async () => json({ data: await detectAgents() }),
        POST: async () => json({ data: await refreshAgents() }), // Rescan Host: drop cache, re-probe
      },
      "/agents/select": {
        POST: async (req) => {
          const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
          const id = typeof body?.id === "string" ? body.id : "";
          if (!AGENT_CLIS.some((a) => a.id === id)) {
            return json({ error: `unknown agent cli: ${id}` }, 400);
          }
          setSetting(deps.db, "agent.cli", id);
          // Model ids are CLI-scoped: a switch without an explicit pick must not
          // inherit the previous CLI's id (an opencode id is invalid for goose).
          setSetting(deps.db, "agent.model", typeof body?.model === "string" ? body.model.trim() : "");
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
            const data: AgentModelsResponse["data"] = { models: await listAgentModels(id) };
            return json({ data });
          } catch (e) {
            const data: AgentModelsResponse["data"] = {
              models: [],
              error: e instanceof Error ? e.message : String(e),
            };
            return json({ data });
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
            return new Response(null, { status: 201 });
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
            ? new Response(null, { status: 204 })
            : new Response(null, { status: 404 }),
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
          if (!getServer(deps.db, body.serverUuid)) {
            return json({ error: "unknown serverUuid" }, 400);
          }
          if (isServerDeleting(body.serverUuid)) return json({ error: "server deletion in progress" }, 409);
          const s = createSession(deps.db, body.serverUuid, typeof body.title === "string" ? body.title : undefined);
          return json({ data: s }, 201);
        },
        DELETE: async (req) => {
          const body = await req.json().catch(() => null);
          const ids = Array.isArray(body?.ids)
            ? (body.ids as unknown[]).filter((x): x is string => typeof x === "string")
            : [];
          try {
            return await withSessionLocks(ids, async () => {
              await purgeBackends(ids);
              return json({ data: { deleted: deleteSessions(deps.db, ids) } });
            });
          } catch (e) { return deletionError(e); }
        },
      },
      "/sessions/:id": {
        PATCH: async (req) => {
          const body = await req.json().catch(() => null);
          if (!body || typeof body !== "object") return json({ error: "json body required" }, 400);
          const title = typeof body.title === "string" ? body.title.trim() : undefined;
          if (body.title !== undefined && (title === undefined || title.length < 1 || title.length > 100)) {
            return json({ error: "title must be a 1-100 char string" }, 400);
          }
          if (body.pinned !== undefined && typeof body.pinned !== "boolean") {
            return json({ error: "pinned must be boolean" }, 400);
          }
          if (!getSession(deps.db, req.params.id)) return new Response(null, { status: 404 });
          if (title !== undefined) setSessionTitle(deps.db, req.params.id, title);
          if (body.pinned !== undefined) setSessionPinned(deps.db, req.params.id, body.pinned);
          return json({ data: getSession(deps.db, req.params.id) });
        },
      },
      "/settings/context": {
        GET: () => json({ data: getContextSettings(deps.db) }),
        PUT: async (req) => {
          const body = await req.json().catch(() => null);
          const { limit, autoCompact, threshold } = (body ?? {}) as Record<string, unknown>;
          if (!Number.isInteger(limit) || (limit as number) < 4096 || (limit as number) > 2_000_000) {
            return json({ error: "limit must be an integer 4096..2000000" }, 400);
          }
          if (typeof autoCompact !== "boolean") return json({ error: "autoCompact must be boolean" }, 400);
          if (typeof threshold !== "number" || !(threshold >= 0.5 && threshold <= 0.95)) {
            return json({ error: "threshold must be a number 0.5..0.95" }, 400);
          }
          const s = { limit: limit as number, autoCompact, threshold };
          setContextSettings(deps.db, s);
          return json({ data: s });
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
          if (!session) return new Response(null, { status: 404 });
          const linked = getAgentLink(deps.db, session.id);
          const globalCli = getSetting(deps.db, "agent.cli");
          const globalModel = getSetting(deps.db, "agent.model");
          const cli = linked?.cli ?? globalCli;
          const model = linked ? linked.model : globalModel; // null = backend default, not current global model
          if (cli) {
            // CLI agent mode: the installed agent (own keys, own tool loop, coalesce
            // MCP for Pterodactyl) executes the turn; we mirror prompt + reply.
            // Target must exist before any process work; policy prefix is guidance.
            if (!getServer(deps.db, session.serverUuid)) {
              return json({ error: `no server profile for uuid ${session.serverUuid}` }, 404);
            }
            // Same per-session lock as native turns: a concurrent send/compact
            // must conflict (409) instead of interleaving persisted messages.
            try {
              const reply = await withSessionLock(session.id, async () => {
                if (!getSession(deps.db, session.id) || !getServer(deps.db, session.serverUuid)) return json({ error: "session or server no longer exists" }, 404);
                if (isServerDeleting(session.serverUuid)) return json({ error: "server deletion in progress" }, 409);
                // Warm-up gate: a CLI whose last probe failed gets one inline
                // re-probe; a fresh failure rejects fast (503) instead of
                // running a doomed turn against a dead backend.
                const st = warmupState(`cli:${cli}`);
                if (st && !st.ok) {
                  const fresh = await warmupCli(deps.db, cli, model || undefined);
                  if (!fresh.ok) return json({ error: `agent backend not responding (${cli}): ${fresh.detail}` }, 503);
                }
                const ws = ensureWorkspace(deps.db, session.serverUuid);
                const cwd = ensureChatDirectory(ws, session.id);
                let link = getAgentLink(deps.db, session.id);
                if (!link) {
                  setAgentLink(deps.db, session.id, cli, null, model);
                  link = getAgentLink(deps.db, session.id)!;
                }
                let ref = link.ref;
                if (ref) {
                  if (!(await cliBackend.backendSessionExists(cli, ref, cwd))) {
                    // Backend dropped its session (failed first turn, manual
                    // purge, expiry). The Coalesce transcript is canonical:
                    // restart the backend conversation instead of bricking
                    // the chat with a 409.
                    logger.warn("linked backend session missing; restarting backend conversation", { id: session.id, cli });
                    setAgentLink(deps.db, session.id, cli, null, model);
                    ref = null;
                  }
                } else {
                  ref = await cliBackend.resolveRef(cli, session.id, cwd);
                  if (ref) setAgentLink(deps.db, session.id, cli, ref, model ?? "");
                }
                // Inject context once per backend conversation, including recovered pending bindings.
                // The disclosure rides along on every turn, not just the first:
                // a resumed backend conversation must keep stating its boundary.
                const profile = getServer(deps.db, session.serverUuid)!;
                const boundary = turnBoundary(cli, { panelUrl: profile.panelUrl, credentialsRef: profile.credentialsRef, serverUuid: session.serverUuid, runId: session.id, planMode: body.planMode === true });
                if (boundary.refused) {
                  logger.warn("cli turn refused: gate unavailable", { id: session.id, cli, reason: boundary.refused });
                  return json({ error: boundary.refused }, 503);
                }
                const disclosure = boundary.disclosure;
                const prompt = ref
                  ? `${disclosure ? disclosure + "\n\n" : ""}${body.content}`
                  : `${buildCliContextPrefix(session.serverUuid, readSetup(ws))}${disclosure ? "\n\n" + disclosure : ""}\n\n[Task]\n${body.content}`;
                addMessage(deps.db, session.id, "user", body.content);
                // Live mirror for CLI turns: goose stream-json events are normalized
                // onto the same agent event bus the native loop uses, so the
                // transcript streams text + tool activity instead of one final blob.
                emitAgentEvent({ type: "agent:task_start", taskId: session.id, serverUuid: session.serverUuid, prompt: body.content });
                let reply = "";
                const stopSignal = beginSessionTurn(session.id);
                const turnToken = boundary.gated
                  ? issueTurnToken({ serverUuid: session.serverUuid, runId: session.id, planMode: body.planMode === true })
                  : "";
                const turnEnv = turnToken
                  ? { ...boundary.env, COALESCE_IPC_URL: `http://127.0.0.1:${config.ipcPort}`, COALESCE_TURN_TOKEN: turnToken }
                  : boundary.env;
                try {
                  reply = await cliBackend.runCliAgent(
                    cli,
                    prompt,
                    model || undefined,
                    undefined,
                    (ev) => {
                      if (ev.kind === "tool") {
                        emitAgentEvent({ type: "agent:tool", taskId: session.id, tool: ev.name, argsPreview: ev.argsPreview, toolCallId: ev.callId });
                      } else if (ev.kind === "tool_result") {
                        emitAgentEvent({ type: "agent:tool_result", taskId: session.id, tool: ev.name, ok: ev.ok, toolCallId: ev.callId });
                      } else if (ev.kind === "thought") {
                        emitAgentEvent({ type: "agent:thought", taskId: session.id, text: ev.text });
                      } else {
                        emitAgentEvent({ type: "agent:text_delta", taskId: session.id, text: ev.text });
                      }
                    },
                    // Restriction flags precede the continuity flags.
                    [...boundary.argv, ...sessionArgs(cli, session.id, ref)],
                    cwd,
                    turnEnv,
                    stopSignal
                  );
                } catch (e) {
                  if (wasStopped(session.id)) {
                    reply = "(stopped by operator)";
                  } else {
                  // Durable failure record: after a reload a vanished reply is
                  // indistinguishable from a hang. Persist a marked error reply
                  // (thrown message only - CLI stderr stays drained) and leave
                  // an audit line in the daemon log.
                  const msg = e instanceof Error ? e.message : String(e);
                  logger.error("cli agent turn failed", { id: session.id, cli, error: msg });
                  reply = `Error: agent CLI (${cli}) failed - ${msg}. No reply was produced; resend to retry.`;
                  }
                } finally {
                  endSessionTurn(session.id);
                  if (turnToken) revokeTurnToken(turnToken);
                  emitAgentEvent({ type: "agent:done", taskId: session.id, summary: reply.slice(0, 500) });
                  if (!ref) {
                    try {
                      const resolved = await cliBackend.resolveRef(cli, session.id, cwd);
                      if (resolved) setAgentLink(deps.db, session.id, cli, resolved, model);
                    } catch (e) {
                      // A completed reply must survive lookup failure; the pending binding is recoverable.
                      logger.warn("backend binding recovery failed", { id: session.id, error: String(e) });
                    }
                  }
                }
                addMessage(deps.db, session.id, "assistant", reply);
                updateContextTokens(deps.db, session.id, ws, session.serverUuid);
                if (reply) maybeAutoTitle(deps.db, session.id);
                touchSession(deps.db, session.id);
                return reply;
              });
              if (reply instanceof Response) return reply;
              return json({ data: { reply, compacted: false } });
            } catch (e) {
              return json({ error: e instanceof Error ? e.message : String(e) }, e instanceof SessionBusyError ? 409 : 502);
            }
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
          ctx.planMode = body.planMode === true;
          let result;
          try {
            result = await runSessionTurn(
              { db: deps.db, provider, ctx, sessionId: session.id, signal: req.signal ?? undefined },
              body.content
            );
          } catch (e) {
            if (e instanceof SessionBusyError) {
              return json({ error: "session busy — wait for the active turn to finish" }, 409);
            }
            // Audit line only: the failed run row + missing reply are the durable record.
            logger.error("native agent turn failed", { id: session.id, error: e instanceof Error ? e.message : String(e) });
            throw e;
          }
          return json({ data: result });
        },
      },
      // Operator Stop: unwind the running turn. Everything already executed is
      // persisted, so the next turn resumes from the durable transcript.
      "/sessions/:id/abort": {
        POST: (req) => {
          const id = req.params.id;
          if (!getSession(deps.db, id)) return json({ error: `no session ${id}` }, 404);
          // Already-finished turn: a no-op, not an error — the Stop button may
          // be pressed as the turn completes.
          return json({ data: { stopped: stopSessionTurn(id) } });
        },
      },
      "/approvals/pending": {
        GET: () => json({ data: listPendingApprovals() }),
      },
      "/approvals": {
        POST: async (req) => {
          const body = (await req.json()) as {
            serverUuid?: string;
            runId?: string;
            tool?: string;
            args?: Record<string, unknown>;
          };
          if (!body.serverUuid || !body.runId || !body.tool || !body.args) {
            return json({ error: "missing required approval fields: serverUuid, runId, tool, args" }, 400);
          }
          if (!getServer(deps.db, body.serverUuid)) {
            return json({ error: `no server profile for uuid ${body.serverUuid}` }, 404);
          }
          const id = recordApproval(deps.db, body.serverUuid, body.runId, body.tool, body.args);
          return json({ data: { id, serverUuid: body.serverUuid, runId: body.runId, tool: body.tool } }, 201);
        },
      },
      "/approvals/:id/grant": {
        POST: async (req) => {
          let body: { serverUuid?: string; runId?: string; tool?: string; args?: Record<string, unknown> } | undefined;
          try {
            const parsed = (await req.json()) as Record<string, unknown>;
            if (parsed && typeof parsed === "object") body = parsed;
          } catch {
            // optional body
          }
          const res = grantPendingApproval(req.params.id, deps.db, body);
          if (!res.ok) {
            return json({ error: res.reason ?? "failed to grant approval" }, 400);
          }
          return json({ data: { granted: true } });
        },
      },
      "/approvals/:id/deny": {
        POST: (req) => {
          const ok = denyPendingApproval(req.params.id);
          if (!ok) return json({ error: "pending approval not found or expired" }, 404);
          return json({ data: { denied: true } });
        },
      },
      "/sessions/:id/compact": {
        POST: async (req) => {
          const session = getSession(deps.db, req.params.id);
          if (!session) return new Response(null, { status: 404 });
          const { provider, ctx } = await buildAgentContext(deps.db, session.serverUuid, false);
          let summary;
          try {
            summary = await compactSession(
              { db: deps.db, provider, ctx, sessionId: session.id },
              true
            );
          } catch (e) {
            if (e instanceof SessionBusyError) {
              return json({ error: "session busy — wait for the active turn to finish" }, 409);
            }
            throw e;
          }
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
          if (!getServer(deps.db, req.params.uuid)) return json({ error: "unknown server" }, 404);
          const setup: Record<string, string> = {};
          // Server-side bound + validation: allowlisted fields, capped sizes.
          const FIELD_LIMITS: Record<string, number> = {
            description: 2000,
            context: 4000,
            conventions: 4000,
            instructions: 8000,
          };
          for (const [k, limit] of Object.entries(FIELD_LIMITS)) {
            const v = (body as Record<string, unknown>)[k];
            if (v === undefined) continue;
            if (typeof v !== "string") return json({ error: `${k} must be a string` }, 400);
            if (v.length > limit) return json({ error: `${k} exceeds ${limit} characters` }, 400);
            setup[k] = v;
          }
          const ws = ensureWorkspace(deps.db, req.params.uuid);
          writeSetup(ws, setup);
          setSetupDone(deps.db, req.params.uuid);
          return json({ data: { ok: true } });
        },
      },
      "/workspace/:uuid/prompt-preview": {
        GET: async (req) => {
          const row = getWorkspace(deps.db, req.params.uuid);
          if (!row) return json({ error: "no server workspace" }, 404);
          const ws = openWorkspace(row.path);
          const setup = readSetup(ws);
          return json({
            data: {
              // Full effective native prompt + the Coalesce-supplied CLI prefix.
              // The external CLI's own hidden system prompt is never claimed or shown.
              native: { systemPrompt: buildSessionSystemPrompt(deps.db, ws, req.params.uuid) },
              cli: { prefix: buildCliContextPrefix(req.params.uuid, setup) },
              // Nonsecret effective settings — secret values stay in the store,
              // only their source is named. Provider key never appears.
              settings: await providerStatus(deps.db),
              sections: [
                { label: "Target policy", source: "coalesce", readOnly: true },
                { label: "Bound target", source: "coalesce", readOnly: true },
                { label: "Server description", source: "operator setup", readOnly: false },
                { label: "Operating context", source: "operator setup", readOnly: false },
                { label: "Conventions", source: "operator setup", readOnly: false },
                { label: "Custom instructions", source: "operator setup", readOnly: false },
                { label: "Prior memories", source: "agent memory", readOnly: false },
                { label: "Workspace docs", source: "workspace", readOnly: false },
                { label: "Skills catalog", source: "coalesce", readOnly: true },
                {
                  label: "CLI context prefix",
                  source: "coalesce (supplied portion only — the CLI's own system prompt is not shown)",
                  readOnly: true,
                },
              ],
            },
          });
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
            return content ? json({ data: { name, content } }) : new Response(null, { status: 404 });
          }
          return json({ data: { docs: listDocs(ws) } });
        },
        POST: async (req) => {
          const body = await req.json().catch(() => null);
          if (!body || typeof body.name !== "string" || typeof body.content !== "string") {
            return json({ error: "name and content required" }, 400);
          }
          const row = getWorkspace(deps.db, req.params.uuid);
          if (!row) return new Response(null, { status: 404 });
          const ws = openWorkspace(row.path);
          const name = writeDoc(ws, body.name, body.content);
          return json({ data: { name } }, 201);
        },
      },
      "/servers/:uuid": {
        GET: (req) => {
          const profile = getServer(deps.db, req.params.uuid);
          return profile ? json({ data: profile }) : new Response(null, { status: 404 });
        },
        DELETE: async (req) => {
          try {
            return await withServerDeletion(req.params.uuid, async () => {
              const ids = listSessions(deps.db, req.params.uuid).map((s) => s.id);
              return withSessionLocks(ids, async () => {
                await purgeBackends(ids);
                return new Response(null, { status: deleteServer(deps.db, req.params.uuid) ? 204 : 404 });
              });
            });
          } catch (e) { return deletionError(e); }
        },
      },
  };
  const server = Bun.serve({
    hostname: "127.0.0.1", // loopback only — desktop/Tauri is local; no unauthenticated LAN exposure
    port: config.ipcPort,
    idleTimeout: 0, // default 10s would kill idle desktop connections
    routes: withAuth(routes) as never,
    async fetch(req, srv) {
      const path = new URL(req.url).pathname;
      // Preflight carries no credentials and returns no data — auth-exempt, CORS still allow-listed.
      if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders(req) });
      if (path === "/shutdown" && req.method === "POST") {
        if (!httpAuthorized(req)) return withCors(req, unauthorized());
        deps.shutdown("ipc-request");
        return withCors(req, new Response(null, { status: 202 }));
      }
      // MCP child processes cannot hold the IPC bearer token (it is scrubbed from CLI env).
      // They present a per-turn token instead; see agent/mcp-approval.ts.
      if (path === "/mcp/approve" && req.method === "POST") {
        const input = await req.json().catch(() => null);
        const r = await handleMcpApproval(deps.db, input);
        return new Response(JSON.stringify(r.body), { status: r.status, headers: { "content-type": "application/json" } });
      }
      if (path === "/logs" && srv.upgrade(req, { data: { channel: "logs" } as never })) return; // 101 sent
      if (path === "/agent" && srv.upgrade(req, { data: { channel: "agent" } as never })) return; // 101 sent
      return withCors(req, new Response("not found", { status: 404 }));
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
        data.authTimer = setTimeout(() => ws.close(), config.wsAuthTimeoutMs ?? 5000);
      },
      message(ws, msg) {
        const data = ws.data as unknown as { channel?: string; authTimer?: ReturnType<typeof setTimeout> };
        if (data.authTimer !== undefined) {
          const raw = typeof msg === "string" ? msg : String((msg as unknown as { data?: unknown }).data ?? msg);
          let ok = false;
          let lastSeq: number | undefined;
          try {
            const p = JSON.parse(raw) as { type?: string; token?: string; lastSeq?: number };
            ok = p.type === "auth" && p.token === config.ipcToken;
            if (ok) lastSeq = p.lastSeq;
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
          // Resume: replay what the client missed since its watermark. Overlap
          // with the already-attached live stream is expected — the client
          // dedupes by seq and refetches canonical state on epoch change.
          if (data.channel === "agent" && typeof lastSeq === "number") {
            for (const e of replaySince(lastSeq)) ws.send(JSON.stringify(e));
          }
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

  const unsubLog = onLog((line) => server.publish("logs", line));
  const unsubAgent = onAgentEvent((e) => server.publish("agent", JSON.stringify(e)));
  logger.info("ipc server listening", { port: server.port });
  // Drop the stream publishers on stop — test suites start many short-lived
  // servers; a leaked listener would publish into a stopped server forever.
  const stopServer = server.stop.bind(server);
  server.stop = (...args: Parameters<typeof stopServer>) => {
    unsubLog();
    unsubAgent();
    return stopServer(...args);
  };
  return server;
}
