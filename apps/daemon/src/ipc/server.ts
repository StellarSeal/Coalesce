// HTTP + WebSocket IPC server for the Tauri desktop client.
// See .agents/docs/bun-daemon-stack.md §3 (Bun.serve, idleTimeout gotcha).

import { timingSafeEqual } from "node:crypto";
import type { Config } from "../config";
import type { Db } from "../db";
import { logger, onLog } from "../log";
import { onAgentEvent, replaySince, eventEpoch, emitAgentEvent } from "../agent/events";
import { listServers, getServer, upsertServer, deleteServer, getWorkspace } from "../db/queries";
import { listSessions, createSession, deleteSessions, getSession, listMessages } from "../db/queries";
import { setSessionTitle, setSessionPinned, getContextSettings, setContextSettings } from "../db/queries";
import { getAgentLink } from "../db/queries";
import { resolveRef, deleteBackendSession, backendSessionExists } from "../agent/cli-session";
import { listAccessPoints, getAccessPoint, addAccessPoint, updateAccessPoint, deleteAccessPoint, getSftpConfig, upsertSftpConfig, deleteSftpConfig, listKnownHosts, deleteKnownHost, isCredentialRefInUse, isWorkspacePathInUse, getSetting, setSetting } from "../db/queries";
import { sftpCredentialRef } from "../sftp/client";
import {
  buildMcpRegistrationEnv,
  inspectProviderRegistrations,
  MCP_PROVIDERS,
  registerMcpProvider,
  type McpProvider,
} from "../mcp/register-lib";
import {
  getKnowledgeDocument,
  listKnowledgeClaims,
  listKnowledgeDocuments,
  searchKnowledge,
  upsertKnowledgeDocument,
} from "../knowledge/bank";
import {
  appendOpsLog,
  deleteKnowledgeDocument,
  reviewKnowledgeClaim,
  transitionKnowledgeStatus,
} from "../knowledge/lifecycle";
import { cancelJob, createJob, getJob, listJobs, type CreateJobStepInput } from "../orchestrator/jobs";
import {
  createScheduledTask,
  deleteScheduledTask,
  getScheduledTask,
  listScheduledTasks,
  updateScheduledTask,
} from "../orchestrator/scheduler";
import { DISCOVERY_SHARDS, runDiscoverySwarm, type DiscoveryShardId } from "../swarm/discovery";
import { approveSwarmBatch, auditSwarmCandidates, rejectSwarmBatch } from "../swarm/audit";
import {
  createHarnessDiscoveryRunner,
  getKnowledgeOrchestratorConfig,
  setKnowledgeOrchestratorConfig,
  suggestLowCostModels,
} from "../orchestrator/knowledge-router";
import { detectKnowledgeFetchIntent } from "@coalesce/shared";
import { buildAgentContext, providerStatus, checkProviderConnection } from "../agent";
import { buildSessionSystemPrompt } from "../session/index";
import { buildCliContextPrefix } from "../agent/policy";
import { handleMcpApproval } from "../agent/mcp-approval";
import { storeSecret, getSecret, deleteSecret } from "../security/secrets";
import { fetchPanelServers } from "../api/pterodactyl";
import { detectAgents, refreshAgents, runCliAgent, AGENT_CLIS, listAgentModels } from "../agent/detect";
import { probeHarnesses } from "../harness/registry";
import { runSessionTurn, compactSession, withSessionLocks, withServerDeletion, isServerDeleting, SessionBusyError } from "../session";
import { runCliSessionTurn } from "../session/cli-turn";
import { getHarness } from "../harness/registry";
import { stopSessionTurn } from "../session/abort";
import {
  listPendingApprovals,
  recordApproval,
  grantPendingApproval,
  denyPendingApproval,
} from "../agent/approval";
import { getCapability } from "../capabilities/registry";
import { listAuditEvents } from "../capabilities/audit";
import type {
  AgentModelsResponse,
  KnowledgeClaimStatus,
  KnowledgeClassification,
  KnowledgeFormat,
  KnowledgeScope,
  KnowledgeStatus,
  PermissionMode,
} from "@coalesce/shared";
import { ensureChatDirectory, ensureWorkspace, openWorkspace, readSetup, writeSetup, listDocs, readDoc, writeDoc, setSetupDone, removeChatDirectory, removeWorkspaceDirectory } from "../workspace";

/** Constant-time UTF-8 token comparison. Rejects empty or unequal-length tokens. */
export function timingSafeTokenEqual(provided: string, expected: string): boolean {
  if (!provided || !expected) return false;
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}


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

/**
 * Validate Native OpenAI-compatible provider baseUrl:
 * - Only http: and https: schemes permitted; embedded URL user:pass credentials rejected.
 * - http: allowed strictly for loopback, RFC1918 LAN, and Tailscale (100.64.0.0/10) hosts;
 *   all public hosts must use https:.
 */
export function validateProviderBaseUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new Error("baseUrl must be a valid URL");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error("baseUrl must use http or https");
  }
  if (url.username || url.password) {
    throw new Error("baseUrl must not include embedded credentials");
  }
  if (url.protocol === "http:") {
    const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    const isLoopback = host === "localhost" || host === "::1" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
    const isRfc1918 =
      /^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host) ||
      /^192\.168\.\d{1,3}\.\d{1,3}$/.test(host) ||
      /^172\.(1[6-9]|2\d|3[0-1])\.\d{1,3}\.\d{1,3}$/.test(host);
    const isTailscale = /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}$/.test(host);
    if (!isLoopback && !isRfc1918 && !isTailscale) {
      throw new Error("http baseUrl is allowed only for loopback, RFC1918 LAN, or Tailscale hosts; use https");
    }
  }
  return trimmed.replace(/\/+$/, "");
}

const json = (data: unknown, status = 200): Response => Response.json(data, { status });

export interface IpcDeps {
  db: Db;
  shutdown: (reason: string) => void;
  cli?: {
    resolveRef: typeof resolveRef;
    deleteBackendSession: typeof deleteBackendSession;
    backendSessionExists: typeof backendSessionExists;
    runCliAgent: typeof runCliAgent;
    getHarness?: typeof getHarness;
  };
}

export function startIpcServer(config: Config, deps: IpcDeps) {
  const cliBackend = deps.cli ?? { resolveRef, deleteBackendSession, backendSessionExists, runCliAgent, getHarness };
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
  const purgeUnusedCredentials = async (refs: Array<string | null | undefined>, ctx: Record<string, unknown>) => {
    const unique = [...new Set(refs.filter((r): r is string => Boolean(r)))];
    for (const ref of unique) {
      if (!isCredentialRefInUse(deps.db, ref)) {
        try {
          await deleteSecret(ref);
        } catch (e) {
          logger.warn("credential cleanup failed", { ...ctx, ref, error: String(e) });
        }
      }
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
    const header = req.headers.get("authorization") ?? "";
    if (!header.startsWith("Bearer ")) return false;
    return timingSafeTokenEqual(header.slice(7), config.ipcToken);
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
      // --- Act 2: onboarding — provider, credentials, Pterodactyl, access points ---
      "/agents/detect": {
        GET: async () => json({ data: await detectAgents() }),
        POST: async () => json({ data: await refreshAgents() }), // Rescan Host: drop cache, re-probe
      },
      "/harnesses": {
        GET: async () => json({ data: await probeHarnesses() }),
      },
      "/harnesses/rescan": {
        POST: async () => {
          await refreshAgents();
          return json({ data: await probeHarnesses() });
        },
      },
      "/agents/select": {
        POST: async (req) => {
          const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
          const rawId = body?.id;
          // null / "" / "native" clears the CLI default and returns to Coalesce Native mode.
          if (rawId === null || rawId === "" || rawId === "native") {
            setSetting(deps.db, "agent.cli", "");
            setSetting(deps.db, "agent.model", "");
            return json({ data: { ok: true } }, 201);
          }
          const id = typeof rawId === "string" ? rawId : "";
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
              id: getSetting(deps.db, "agent.cli") || null,
              model: getSetting(deps.db, "agent.model") || null,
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
          let baseUrl: string | undefined;
          if (typeof body?.baseUrl === "string" && body.baseUrl.trim()) {
            try {
              baseUrl = validateProviderBaseUrl(body.baseUrl);
            } catch (e) {
              return json({ error: e instanceof Error ? e.message : String(e) }, 400);
            }
          }
          const r = await checkProviderConnection(deps.db, {
            apiKey: typeof body?.apiKey === "string" ? body.apiKey : undefined,
            model: typeof body?.model === "string" ? body.model : undefined,
            baseUrl,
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
          let safeBaseUrl = "";
          if (typeof body.baseUrl === "string" && body.baseUrl.trim()) {
            try {
              safeBaseUrl = validateProviderBaseUrl(body.baseUrl);
            } catch (e) {
              return bad(e instanceof Error ? e.message : String(e));
            }
          }
          await storeSecret("llm/api-key", body.apiKey);
          setSetting(deps.db, "llm.provider", body.provider);
          setSetting(deps.db, "llm.model", body.model);
          setSetting(deps.db, "llm.base-url", safeBaseUrl);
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
        PATCH: async (req) => {
          const id = Number(req.params.id);
          const existing = getAccessPoint(deps.db, id);
          if (!existing) return new Response(null, { status: 404 });
          const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
          if (!body) return json({ error: "invalid JSON body" }, 400);
          const bad = (msg: string) => json({ error: msg }, 400);
          const patch: {
            name?: string;
            panelUrl?: string;
            clientKeyRef?: string;
            appKeyRef?: string | null;
          } = {};
          if ("name" in body) {
            if (typeof body.name !== "string" || !body.name.trim()) return bad("name must be non-empty string");
            patch.name = body.name.trim();
          }
          if ("panelUrl" in body) {
            if (typeof body.panelUrl !== "string" || !/^https?:\/\//.test(body.panelUrl)) {
              return bad("panelUrl must be http(s)");
            }
            patch.panelUrl = body.panelUrl.replace(/\/+$/, "");
          }
          if ("clientKeyRef" in body) {
            if (typeof body.clientKeyRef !== "string" || !body.clientKeyRef.trim()) {
              return bad("clientKeyRef must be non-empty string");
            }
            patch.clientKeyRef = body.clientKeyRef.trim();
          }
          if ("appKeyRef" in body) {
            if (body.appKeyRef !== null && (typeof body.appKeyRef !== "string" || !body.appKeyRef.trim())) {
              return bad("appKeyRef must be non-empty string or null");
            }
            patch.appKeyRef = typeof body.appKeyRef === "string" ? body.appKeyRef.trim() : null;
          }
          const updated = updateAccessPoint(deps.db, id, patch);
          if (!updated) return new Response(null, { status: 404 });
          const replaced: Array<string | null> = [];
          if (existing.clientKeyRef !== updated.clientKeyRef) replaced.push(existing.clientKeyRef);
          if (existing.appKeyRef && existing.appKeyRef !== updated.appKeyRef) replaced.push(existing.appKeyRef);
          if (replaced.length > 0) await purgeUnusedCredentials(replaced, { accessPointId: id });
          return json({ data: updated });
        },
        DELETE: async (req) => {
          const id = Number(req.params.id);
          const ap = getAccessPoint(deps.db, id);
          if (!deleteAccessPoint(deps.db, id)) return new Response(null, { status: 404 });
          if (ap) await purgeUnusedCredentials([ap.clientKeyRef, ap.appKeyRef], { accessPointId: id });
          return new Response(null, { status: 204 });
        },
      },
      "/access-points/:id/refresh": {
        POST: async (req) => {
          const id = Number(req.params.id);
          const ap = getAccessPoint(deps.db, id);
          if (!ap) return new Response(null, { status: 404 });
          try {
            const clientKey = await getSecret(ap.clientKeyRef);
            let appKey: string | undefined;
            let appKeyLookupError: string | undefined;
            if (ap.appKeyRef) {
              try {
                appKey = await getSecret(ap.appKeyRef);
              } catch (e) {
                appKey = undefined;
                appKeyLookupError = e instanceof Error ? e.message : String(e);
              }
            }
            const r = await fetchPanelServers(ap.panelUrl, clientKey, appKey);
            for (const srv of r.servers) {
              upsertServer(deps.db, {
                name: srv.name,
                panelUrl: ap.panelUrl,
                uuid: srv.uuid,
                credentialsRef: ap.clientKeyRef,
                nodeId: srv.nodeId,
              });
            }
            return json({
              data: {
                accessPoint: ap,
                servers: r.servers,
                imported: r.servers.length,
                appKeyUsed: r.appKeyUsed,
                appKeyError: r.appKeyError ?? appKeyLookupError,
              },
            });
          } catch (e) {
            return json({ error: e instanceof Error ? e.message : String(e) }, 400);
          }
        },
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
              const targets: { id: string; wsPath: string }[] = [];
              for (const id of ids) {
                const s = getSession(deps.db, id);
                if (!s) continue;
                const ws = getWorkspace(deps.db, s.serverUuid);
                if (ws) targets.push({ id, wsPath: ws.path });
              }
              const deleted = deleteSessions(deps.db, ids);
              for (const t of targets) {
                try {
                  removeChatDirectory(openWorkspace(t.wsPath), t.id);
                } catch (e) {
                  logger.warn("chat directory cleanup failed after session delete", { id: t.id, error: String(e) });
                }
              }
              return json({ data: { deleted } });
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
          const permissionMode: PermissionMode = body.permissionMode === "autonomous" ? "autonomous" : "ask";
          if (cli) {
            if (!getServer(deps.db, session.serverUuid)) {
              return json({ error: `no server profile for uuid ${session.serverUuid}` }, 404);
            }
            try {
              const turn = await runCliSessionTurn(
                { db: deps.db, cliBackend, ipcPort: config.ipcPort },
                {
                  sessionId: session.id,
                  serverUuid: session.serverUuid,
                  cli,
                  model: model ?? null,
                  content: body.content,
                  planMode: body.planMode === true,
                  permissionMode,
                  signal: req.signal,
                }
              );
              if (!turn.ok) return json({ error: turn.error }, turn.status);
              return json({ data: { reply: turn.reply, compacted: turn.compacted } });
            } catch (e) {
              return json({ error: e instanceof Error ? e.message : String(e) }, e instanceof SessionBusyError ? 409 : 502);
            }
          }
          let built: Awaited<ReturnType<typeof buildAgentContext>>;
          try {
            built = await buildAgentContext(deps.db, session.serverUuid);
          } catch (e) {
            // Missing profile / unconfigured provider: explicit rejection, no turn.
            return json({ error: e instanceof Error ? e.message : String(e) }, 400);
          }
          const { provider, ctx } = built;
          ctx.planMode = body.planMode === true;
          ctx.permissionMode = permissionMode;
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
          if (!getCapability(body.tool)) {
            return json({ error: `unsupported capability: ${body.tool}` }, 400);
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
          const ok = denyPendingApproval(req.params.id, deps.db);
          if (!ok) return json({ error: "pending approval not found or expired" }, 404);
          return json({ data: { denied: true } });
        },
      },
      "/audit": {
        GET: (req) => {
          const url = new URL(req.url);
          const serverId = url.searchParams.get("serverId") ?? undefined;
          const runId = url.searchParams.get("runId") ?? undefined;
          const limitRaw = url.searchParams.get("limit");
          const limit = limitRaw ? Number(limitRaw) : undefined;
          return json({
            data: listAuditEvents(deps.db, {
              serverId,
              runId,
              limit: Number.isFinite(limit) ? limit : undefined,
            }),
          });
        },
      },
      "/sessions/:id/compact": {
        POST: async (req) => {
          const session = getSession(deps.db, req.params.id);
          if (!session) return new Response(null, { status: 404 });
          const { provider, ctx } = await buildAgentContext(deps.db, session.serverUuid);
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
      "/scheduler/tasks": {
        GET: (req) => {
          const url = new URL(req.url);
          const serverUuid = url.searchParams.get("serverUuid") || undefined;
          return json({ data: listScheduledTasks(deps.db, serverUuid) });
        },
        POST: async (req) => {
          const body = (await req.json().catch(() => null)) as {
            serverUuid?: unknown;
            name?: unknown;
            intervalSeconds?: unknown;
            mode?: unknown;
            enabled?: unknown;
            mutating?: unknown;
            harnessId?: unknown;
            prompt?: unknown;
            maxRetries?: unknown;
          } | null;
          if (
            !body ||
            typeof body.serverUuid !== "string" ||
            typeof body.name !== "string" ||
            typeof body.intervalSeconds !== "number" ||
            typeof body.prompt !== "string"
          ) {
            return json({ error: "serverUuid, name, intervalSeconds, and prompt required" }, 400);
          }
          if (!getServer(deps.db, body.serverUuid)) return new Response(null, { status: 404 });
          const task = createScheduledTask(deps.db, {
            serverUuid: body.serverUuid,
            name: body.name,
            intervalSeconds: body.intervalSeconds,
            mode: body.mode === "always" ? "always" : "desktop_only",
            enabled: body.enabled !== false,
            mutating: body.mutating === true,
            harnessId: typeof body.harnessId === "string" ? body.harnessId : null,
            prompt: body.prompt,
            maxRetries: typeof body.maxRetries === "number" ? body.maxRetries : undefined,
          });
          return json({ data: task }, 201);
        },
      },
      "/scheduler/tasks/:id": {
        GET: (req) => {
          const task = getScheduledTask(deps.db, req.params.id);
          return task ? json({ data: task }) : new Response(null, { status: 404 });
        },
        PATCH: async (req) => {
          const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
          if (!body) return json({ error: "json body required" }, 400);
          const updated = updateScheduledTask(deps.db, req.params.id, {
            name: typeof body.name === "string" ? body.name : undefined,
            intervalSeconds: typeof body.intervalSeconds === "number" ? body.intervalSeconds : undefined,
            mode: body.mode === "always" || body.mode === "desktop_only" ? body.mode : undefined,
            enabled: typeof body.enabled === "boolean" ? body.enabled : undefined,
            mutating: typeof body.mutating === "boolean" ? body.mutating : undefined,
            harnessId: typeof body.harnessId === "string" || body.harnessId === null ? (body.harnessId as string | null) : undefined,
            prompt: typeof body.prompt === "string" ? body.prompt : undefined,
            maxRetries: typeof body.maxRetries === "number" ? body.maxRetries : undefined,
            nextRunAt: typeof body.nextRunAt === "string" ? body.nextRunAt : undefined,
          });
          return updated ? json({ data: updated }) : new Response(null, { status: 404 });
        },
        DELETE: (req) =>
          deleteScheduledTask(deps.db, req.params.id)
            ? new Response(null, { status: 204 })
            : new Response(null, { status: 404 }),
      },
      "/jobs": {
        GET: (req) => {
          const url = new URL(req.url);
          const serverUuid = url.searchParams.get("serverUuid") || undefined;
          const limit = url.searchParams.get("limit") ? Number(url.searchParams.get("limit")) : undefined;
          return json({ data: listJobs(deps.db, serverUuid, Number.isFinite(limit) ? limit : 50) });
        },
        POST: async (req) => {
          const body = (await req.json().catch(() => null)) as {
            serverUuid?: unknown;
            title?: unknown;
            mutating?: unknown;
            createdBy?: unknown;
            steps?: unknown;
          } | null;
          if (!body || typeof body.serverUuid !== "string" || typeof body.title !== "string" || !Array.isArray(body.steps)) {
            return json({ error: "serverUuid, title, and steps[] required" }, 400);
          }
          const profile = getServer(deps.db, body.serverUuid);
          if (!profile) return new Response(null, { status: 404 });
          try {
            const job = createJob(deps.db, {
              serverUuid: profile.uuid,
              serverId: profile.serverId || profile.uuid,
              title: body.title,
              mutating: body.mutating === true,
              createdBy: typeof body.createdBy === "string" ? body.createdBy : "operator",
              steps: body.steps as CreateJobStepInput[],
            });
            return json({ data: job }, 201);
          } catch (e) {
            return json({ error: String((e as Error).message || e) }, 400);
          }
        },
      },
      "/jobs/:id/cancel": {
        POST: (req) => {
          const job = cancelJob(deps.db, req.params.id);
          return job ? json({ data: job }) : new Response(null, { status: 404 });
        },
      },
      "/jobs/:id": {
        GET: (req) => {
          const job = getJob(deps.db, req.params.id);
          return job ? json({ data: job }) : new Response(null, { status: 404 });
        },
      },
      "/mcp/providers": {
        GET: () => json({ data: inspectProviderRegistrations() }),
      },
      "/mcp/register": {
        POST: async (req) => {
          const body = (await req.json().catch(() => null)) as {
            provider?: unknown;
            project?: unknown;
            allowDestructive?: unknown;
          } | null;
          const provider = typeof body?.provider === "string" ? body.provider.toLowerCase() : "";
          if (!provider || (provider !== "all" && !MCP_PROVIDERS.includes(provider as McpProvider))) {
            return json({ error: `provider must be one of: ${MCP_PROVIDERS.join(", ")}, all` }, 400);
          }
          const env = buildMcpRegistrationEnv({
            allowDestructive: body?.allowDestructive === true,
          });
          const targets: McpProvider[] = provider === "all" ? MCP_PROVIDERS : [provider as McpProvider];
          const written = targets.map((p) => ({
            provider: p,
            configPath: registerMcpProvider(p, { env, project: body?.project === true }),
          }));
          return json({ data: written });
        },
      },
      "/sftp/known-hosts": {
        GET: () => json({ data: listKnownHosts(deps.db) }),
        DELETE: async (req) => {
          const body = (await req.json().catch(() => null)) as { host?: unknown; port?: unknown } | null;
          if (!body || typeof body.host !== "string" || typeof body.port !== "number") {
            return json({ error: "host and port required" }, 400);
          }
          return deleteKnownHost(deps.db, body.host, body.port)
            ? new Response(null, { status: 204 })
            : new Response(null, { status: 404 });
        },
      },
      "/servers/:uuid/knowledge": {
        GET: (req) => {
          if (!getServer(deps.db, req.params.uuid)) return new Response(null, { status: 404 });
          const url = new URL(req.url);
          const scope = url.searchParams.get("scope") as KnowledgeScope | null;
          const status = url.searchParams.get("status") as KnowledgeStatus | null;
          const includeSensitive = url.searchParams.get("includeSensitive") === "1";
          return json({
            data: listKnowledgeDocuments(deps.db, req.params.uuid, {
              scope: scope || undefined,
              status: status || undefined,
              includeSensitive,
            }),
          });
        },
        POST: async (req) => {
          const profile = getServer(deps.db, req.params.uuid);
          if (!profile) return new Response(null, { status: 404 });
          const body = (await req.json().catch(() => null)) as {
            path?: unknown;
            title?: unknown;
            format?: unknown;
            scope?: unknown;
            classification?: unknown;
            status?: unknown;
            content?: unknown;
            sourceRef?: unknown;
            sourcePath?: unknown;
            createdBy?: unknown;
          } | null;
          if (!body || typeof body.path !== "string" || typeof body.content !== "string") {
            return json({ error: "path and content required" }, 400);
          }
          const format = (typeof body.format === "string" ? body.format : "markdown") as KnowledgeFormat;
          if (!["markdown", "json", "csv"].includes(format)) {
            return json({ error: "invalid format" }, 400);
          }
          try {
            const doc = upsertKnowledgeDocument(deps.db, {
              serverUuid: profile.uuid,
              serverId: profile.serverId || profile.uuid,
              path: body.path,
              title: typeof body.title === "string" ? body.title : body.path,
              format,
              scope: (typeof body.scope === "string" ? body.scope : "notes") as KnowledgeScope,
              classification: (typeof body.classification === "string"
                ? body.classification
                : "operator_internal") as KnowledgeClassification,
              status: (typeof body.status === "string" ? body.status : "candidate") as KnowledgeStatus,
              content: body.content,
              sourceRef: typeof body.sourceRef === "string" ? body.sourceRef : null,
              sourcePath: typeof body.sourcePath === "string" ? body.sourcePath : null,
              createdBy: typeof body.createdBy === "string" ? body.createdBy : "operator",
            });
            return json({ data: doc }, 201);
          } catch (e) {
            return json({ error: String((e as Error).message || e) }, 400);
          }
        },
      },
      "/servers/:uuid/knowledge/search": {
        GET: (req) => {
          if (!getServer(deps.db, req.params.uuid)) return new Response(null, { status: 404 });
          const url = new URL(req.url);
          const q = url.searchParams.get("q") || "";
          const scope = url.searchParams.get("scope") as KnowledgeScope | null;
          const maxResults = url.searchParams.get("maxResults") ? Number(url.searchParams.get("maxResults")) : undefined;
          const maxChars = url.searchParams.get("maxChars") ? Number(url.searchParams.get("maxChars")) : undefined;
          return json({
            data: searchKnowledge(deps.db, req.params.uuid, q, {
              scope: scope || undefined,
              includeCandidates: url.searchParams.get("includeCandidates") === "1",
              includeSensitive: url.searchParams.get("includeSensitive") === "1",
              includeArchived: url.searchParams.get("includeArchived") === "1",
              maxResults: Number.isFinite(maxResults) ? maxResults : undefined,
              maxChars: Number.isFinite(maxChars) ? maxChars : undefined,
            }),
          });
        },
      },
      "/servers/:uuid/knowledge/claims": {
        GET: (req) => {
          if (!getServer(deps.db, req.params.uuid)) return new Response(null, { status: 404 });
          const url = new URL(req.url);
          const docId = url.searchParams.get("docId") || undefined;
          return json({ data: listKnowledgeClaims(deps.db, req.params.uuid, docId) });
        },
      },
      "/servers/:uuid/knowledge/claims/:claimId/review": {
        POST: async (req) => {
          if (!getServer(deps.db, req.params.uuid)) return new Response(null, { status: 404 });
          const claimId = Number(req.params.claimId);
          if (!Number.isInteger(claimId) || claimId <= 0) return json({ error: "invalid claimId" }, 400);
          const body = (await req.json().catch(() => null)) as { status?: unknown } | null;
          const status = body?.status as KnowledgeClaimStatus | undefined;
          if (!status || !["verified", "rejected", "candidate"].includes(status)) {
            return json({ error: "status must be verified, rejected, or candidate" }, 400);
          }
          const updated = reviewKnowledgeClaim(deps.db, req.params.uuid, claimId, status);
          return updated ? json({ data: updated }) : new Response(null, { status: 404 });
        },
      },
      "/servers/:uuid/knowledge/ops-log": {
        POST: async (req) => {
          if (!getServer(deps.db, req.params.uuid)) return new Response(null, { status: 404 });
          const ws = getWorkspace(deps.db, req.params.uuid);
          if (!ws) return json({ error: "workspace not configured" }, 404);
          const body = (await req.json().catch(() => null)) as {
            action?: unknown;
            summary?: unknown;
            actor?: unknown;
          } | null;
          if (!body || typeof body.action !== "string" || typeof body.summary !== "string") {
            return json({ error: "action and summary required" }, 400);
          }
          const line = appendOpsLog(ws.path, {
            action: body.action,
            summary: body.summary,
            actor: typeof body.actor === "string" ? body.actor : "operator",
          });
          return json({ data: { line } }, 201);
        },
      },
      "/servers/:uuid/knowledge/:docId/status": {
        POST: async (req) => {
          if (!getServer(deps.db, req.params.uuid)) return new Response(null, { status: 404 });
          const body = (await req.json().catch(() => null)) as { status?: unknown; actor?: unknown } | null;
          const status = body?.status as KnowledgeStatus | undefined;
          if (!status || !["candidate", "reviewed", "published", "archived"].includes(status)) {
            return json({ error: "invalid status" }, 400);
          }
          const ws = getWorkspace(deps.db, req.params.uuid);
          try {
            const doc = transitionKnowledgeStatus(deps.db, req.params.uuid, req.params.docId, status, {
              workspacePath: ws?.path,
              actor: typeof body?.actor === "string" ? body.actor : "operator",
            });
            return json({ data: doc });
          } catch (e) {
            const msg = String((e as Error).message || e);
            return json({ error: msg }, msg.includes("not found") ? 404 : 409);
          }
        },
      },
      "/servers/:uuid/knowledge/:docId": {
        GET: (req) => {
          if (!getServer(deps.db, req.params.uuid)) return new Response(null, { status: 404 });
          const doc = getKnowledgeDocument(deps.db, req.params.uuid, req.params.docId);
          return doc ? json({ data: doc }) : new Response(null, { status: 404 });
        },
        DELETE: (req) => {
          if (!getServer(deps.db, req.params.uuid)) return new Response(null, { status: 404 });
          return deleteKnowledgeDocument(deps.db, req.params.uuid, req.params.docId)
            ? new Response(null, { status: 204 })
            : new Response(null, { status: 404 });
        },
      },
      "/orchestrator/knowledge-config": {
        GET: async () => {
          const config = getKnowledgeOrchestratorConfig(deps.db);
          const harnesses = await probeHarnesses();
          const modelsByHarness: Record<string, string[]> = {};
          await Promise.all(
            harnesses
              .filter((h) => h.installed && h.verified && h.readiness === "ready")
              .map(async (h) => {
                try {
                  modelsByHarness[h.id] = await listAgentModels(h.id);
                } catch {
                  modelsByHarness[h.id] = [];
                }
              })
          );
          const suggestions = suggestLowCostModels(harnesses, modelsByHarness);
          return json({ data: { config, harnesses, modelsByHarness, suggestions } });
        },
        PUT: async (req) => {
          const body = (await req.json().catch(() => null)) as {
            harnessId?: unknown;
            model?: unknown;
            autoRoute?: unknown;
          } | null;
          if (!body || typeof body !== "object") {
            return json({ error: "json body required" }, 400);
          }
          if (body.harnessId !== undefined && body.harnessId !== null && typeof body.harnessId !== "string") {
            return json({ error: "harnessId must be string or null" }, 400);
          }
          if (body.model !== undefined && body.model !== null && typeof body.model !== "string") {
            return json({ error: "model must be string or null" }, 400);
          }
          if (body.autoRoute !== undefined && typeof body.autoRoute !== "boolean") {
            return json({ error: "autoRoute must be boolean" }, 400);
          }
          const saved = setKnowledgeOrchestratorConfig(deps.db, {
            harnessId: typeof body.harnessId === "string" ? body.harnessId : null,
            model: typeof body.model === "string" ? body.model : null,
            autoRoute: body.autoRoute === true,
          });
          return json({ data: saved });
        },
      },
      "/orchestrator/detect-knowledge-fetch": {
        POST: async (req) => {
          const body = (await req.json().catch(() => null)) as { text?: unknown } | null;
          const text = typeof body?.text === "string" ? body.text : "";
          const detection = detectKnowledgeFetchIntent(text);
          const cfg = getKnowledgeOrchestratorConfig(deps.db);
          return json({
            data: {
              detection,
              configured: Boolean(cfg.harnessId && cfg.model),
              config: cfg,
            },
          });
        },
      },
      "/servers/:uuid/swarm/discover": {
        POST: async (req) => {
          const profile = getServer(deps.db, req.params.uuid);
          if (!profile) return new Response(null, { status: 404 });
          const ws = getWorkspace(deps.db, req.params.uuid);
          const body = (await req.json().catch(() => null)) as {
            shards?: unknown;
            harnessId?: unknown;
            model?: unknown;
            dryRun?: unknown;
            useLiveHarness?: unknown;
            maxConcurrency?: unknown;
            maxDurationMs?: unknown;
            maxOutputChars?: unknown;
          } | null;
          const shards = Array.isArray(body?.shards)
            ? (body.shards.filter((s): s is DiscoveryShardId => typeof s === "string"))
            : DISCOVERY_SHARDS.map((s) => s.id);
          const savedCfg = getKnowledgeOrchestratorConfig(deps.db);
          const effectiveHarnessId =
            typeof body?.harnessId === "string" && body.harnessId.trim()
              ? body.harnessId.trim()
              : savedCfg.harnessId;
          const effectiveModel =
            typeof body?.model === "string" && body.model.trim()
              ? body.model.trim()
              : savedCfg.model;
          const adapter = effectiveHarnessId ? getHarness(effectiveHarnessId) : null;
          const useLive =
            body?.dryRun !== true &&
            body?.useLiveHarness !== false &&
            Boolean(effectiveHarnessId && effectiveModel && adapter?.runTurn);
          try {
            const report = await runDiscoverySwarm(deps.db, {
              serverUuid: profile.uuid,
              serverId: profile.serverId || profile.uuid,
              workspacePath: ws?.path,
              shards,
              harnessId: effectiveHarnessId ?? null,
              budget: {
                maxConcurrency: typeof body?.maxConcurrency === "number" ? body.maxConcurrency : undefined,
                maxDurationMs: typeof body?.maxDurationMs === "number" ? body.maxDurationMs : undefined,
                maxOutputChars: typeof body?.maxOutputChars === "number" ? body.maxOutputChars : undefined,
              },
              runner: useLive
                ? createHarnessDiscoveryRunner({
                    db: deps.db,
                    server: profile,
                    harnessId: effectiveHarnessId!,
                    model: effectiveModel,
                    ipcPort: config.ipcPort,
                    workspacePath: ws?.path,
                  })
                : async (shard) => ({
                    title: shard.title,
                    content: `# ${shard.title}\n\n- [inferred] Pending live harness discovery for shard \`${shard.id}\`.`,
                  }),
            });
            return json({ data: report }, 201);
          } catch (e) {
            return json({ error: String((e as Error).message || e) }, 400);
          }
        },
      },
      "/servers/:uuid/swarm/audit": {
        POST: async (req) => {
          if (!getServer(deps.db, req.params.uuid)) return new Response(null, { status: 404 });
          const body = (await req.json().catch(() => null)) as { sourceRef?: unknown; docIds?: unknown } | null;
          const report = auditSwarmCandidates(deps.db, req.params.uuid, {
            sourceRef: typeof body?.sourceRef === "string" ? body.sourceRef : undefined,
            docIds: Array.isArray(body?.docIds)
              ? body.docIds.filter((id): id is string => typeof id === "string")
              : undefined,
          });
          return json({ data: report });
        },
      },
      "/servers/:uuid/swarm/approve": {
        POST: async (req) => {
          if (!getServer(deps.db, req.params.uuid)) return new Response(null, { status: 404 });
          const ws = getWorkspace(deps.db, req.params.uuid);
          const body = (await req.json().catch(() => null)) as {
            docIds?: unknown;
            publish?: unknown;
            verifyObservedClaims?: unknown;
            force?: unknown;
            actor?: unknown;
          } | null;
          const docIds = Array.isArray(body?.docIds)
            ? body.docIds.filter((id): id is string => typeof id === "string")
            : [];
          if (docIds.length === 0) return json({ error: "docIds[] required" }, 400);
          try {
            const res = approveSwarmBatch(deps.db, req.params.uuid, docIds, {
              workspacePath: ws?.path,
              publish: body?.publish === true,
              verifyObservedClaims: body?.verifyObservedClaims === true,
              force: body?.force === true,
              actor: typeof body?.actor === "string" ? body.actor : "operator",
            });
            return json({ data: res });
          } catch (e) {
            return json({ error: String((e as Error).message || e) }, 409);
          }
        },
      },
      "/servers/:uuid/swarm/reject": {
        POST: async (req) => {
          if (!getServer(deps.db, req.params.uuid)) return new Response(null, { status: 404 });
          const body = (await req.json().catch(() => null)) as { docIds?: unknown } | null;
          const docIds = Array.isArray(body?.docIds)
            ? body.docIds.filter((id): id is string => typeof id === "string")
            : [];
          if (docIds.length === 0) return json({ error: "docIds[] required" }, 400);
          return json({ data: rejectSwarmBatch(deps.db, req.params.uuid, docIds) });
        },
      },
      "/servers/:uuid/sftp": {
        GET: (req) => {
          if (!getServer(deps.db, req.params.uuid)) return new Response(null, { status: 404 });
          return json({ data: getSftpConfig(deps.db, req.params.uuid) });
        },
        PUT: async (req) => {
          const profile = getServer(deps.db, req.params.uuid);
          if (!profile) return new Response(null, { status: 404 });
          const body = (await req.json().catch(() => null)) as {
            host?: unknown;
            port?: unknown;
            username?: unknown;
            password?: unknown;
            readOnly?: unknown;
          } | null;
          if (!body || typeof body.host !== "string" || !body.host.trim()) {
            return json({ error: "host required" }, 400);
          }
          const port = body.port === undefined ? 2022 : body.port;
          if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535) {
            return json({ error: "port must be 1..65535" }, 400);
          }
          if (typeof body.username !== "string" || !body.username.trim()) {
            return json({ error: "username required" }, 400);
          }
          if (body.readOnly !== undefined && typeof body.readOnly !== "boolean") {
            return json({ error: "readOnly must be a boolean" }, 400);
          }
          if (body.password !== undefined && typeof body.password !== "string") {
            return json({ error: "password must be a string" }, 400);
          }
          const previous = getSftpConfig(deps.db, profile.uuid);
          const settings = {
            serverUuid: profile.uuid, host: body.host.trim(), port,
            username: body.username.trim(), readOnly: body.readOnly !== false,
          };
          if (!body.password) {
            if (!previous || previous.host !== settings.host || previous.port !== port || previous.username !== settings.username) {
              return json({ error: "Enter a password for this SFTP host, port and username." }, 400);
            }
            return json({ data: upsertSftpConfig(deps.db, { ...settings, credentialsRef: previous.credentialsRef }) });
          }

          // Rotate via a fresh vault entry so a failed save cannot replace the
          // password still used by the previous destination.
          const credentialsRef = sftpCredentialRef(crypto.randomUUID());
          const context = { serverUuid: profile.uuid };
          try {
            await storeSecret(credentialsRef, body.password);
          } catch {
            return json({ error: "Could not save the SFTP password in the OS credential vault." }, 503);
          }
          let unusedRef: string | undefined = credentialsRef;
          try {
            const current = getSftpConfig(deps.db, profile.uuid);
            if (!getServer(deps.db, profile.uuid) || current?.credentialsRef !== previous?.credentialsRef ||
                current?.updatedAt !== previous?.updatedAt) {
              return json({ error: "SFTP settings changed during save. Reload and try again." }, 409);
            }
            const saved = upsertSftpConfig(deps.db, { ...settings, credentialsRef });
            unusedRef = previous?.credentialsRef;
            return json({ data: saved });
          } finally {
            await purgeUnusedCredentials([unusedRef], context);
          }
        },
        DELETE: async (req) => {
          const cfg = getSftpConfig(deps.db, req.params.uuid);
          if (!deleteSftpConfig(deps.db, req.params.uuid)) return new Response(null, { status: 404 });
          if (cfg) await purgeUnusedCredentials([cfg.credentialsRef], { serverUuid: req.params.uuid });
          return new Response(null, { status: 204 });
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
                const profile = getServer(deps.db, req.params.uuid);
                const sftpCfg = getSftpConfig(deps.db, req.params.uuid);
                const wsRow = getWorkspace(deps.db, req.params.uuid);
                const deleted = deleteServer(deps.db, req.params.uuid);
                if (deleted) {
                  if (wsRow && !isWorkspacePathInUse(deps.db, wsRow.path)) {
                    try {
                      removeWorkspaceDirectory(wsRow.path);
                    } catch (e) {
                      logger.warn("workspace directory cleanup failed after server delete", {
                        uuid: req.params.uuid,
                        error: String(e),
                      });
                    }
                  }
                  if (profile || sftpCfg) {
                    await purgeUnusedCredentials(
                      [profile?.credentialsRef, sftpCfg?.credentialsRef],
                      { serverUuid: req.params.uuid }
                    );
                  }
                }
                return new Response(null, { status: deleted ? 204 : 404 });
              });
            });
          } catch (e) { return deletionError(e); }
        },
      },
  };
  const mcpApproveFailTimestamps: number[] = [];
  const MCP_APPROVE_MAX_BYTES = 65_536;
  const MCP_APPROVE_FAIL_WINDOW_MS = 60_000;
  const MCP_APPROVE_FAIL_LIMIT = 20;

  const server = Bun.serve({
    hostname: "127.0.0.1", // loopback only — desktop/Tauri is local; no unauthenticated LAN exposure
    port: config.ipcPort,
    idleTimeout: 0, // default 10s would kill idle desktop connections
    maxRequestBodySize: 4 * 1024 * 1024,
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
        const now = Date.now();
        while (mcpApproveFailTimestamps.length && now - mcpApproveFailTimestamps[0] > MCP_APPROVE_FAIL_WINDOW_MS) {
          mcpApproveFailTimestamps.shift();
        }
        if (mcpApproveFailTimestamps.length >= MCP_APPROVE_FAIL_LIMIT) {
          return new Response(JSON.stringify({ approved: false, reason: "rate limit exceeded" }), {
            status: 429,
            headers: { "content-type": "application/json" },
          });
        }
        const contentLen = Number(req.headers.get("content-length") ?? "0");
        if (Number.isFinite(contentLen) && contentLen > MCP_APPROVE_MAX_BYTES) {
          return new Response(JSON.stringify({ approved: false, reason: "payload too large" }), {
            status: 413,
            headers: { "content-type": "application/json" },
          });
        }
        const rawText = await req.text().catch(() => "");
        if (Buffer.byteLength(rawText, "utf8") > MCP_APPROVE_MAX_BYTES) {
          return new Response(JSON.stringify({ approved: false, reason: "payload too large" }), {
            status: 413,
            headers: { "content-type": "application/json" },
          });
        }
        let input: unknown = null;
        try {
          input = rawText ? JSON.parse(rawText) : null;
        } catch {
          input = null;
        }
        const r = await handleMcpApproval(deps.db, input);
        if (r.status === 401) {
          mcpApproveFailTimestamps.push(Date.now());
        }
        return new Response(JSON.stringify(r.body), { status: r.status, headers: { "content-type": "application/json" } });
      }
      if (path === "/logs" || path === "/agent") {
        const origin = req.headers.get("origin");
        if (origin !== null && !CORS_ORIGINS.has(origin)) {
          return new Response("forbidden origin", { status: 403 });
        }
        const channel = path === "/agent" ? "agent" : "logs";
        if (srv.upgrade(req, { data: { channel } as never })) return; // 101 sent
      }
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
            ok = p.type === "auth" && typeof p.token === "string" && timingSafeTokenEqual(p.token, config.ipcToken);
            if (ok) lastSeq = p.lastSeq;
          } catch {
            ok = timingSafeTokenEqual(raw, config.ipcToken);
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
