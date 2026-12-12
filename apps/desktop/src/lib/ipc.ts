import type {
  ServerProfile,
  ChatSession,
  ChatMessage,
  PteroAccessPoint,
  PteroServerSummary,
  ProviderStatus,
  AgentCliInfo,
  AgentCurrent,
  AgentModelsResponse,
} from "@coalesce/shared";

import { isTauri, _setIpcPortForTest, httpBaseUrl, wsBaseUrl } from "./ipc-config";

export { isTauri, _setIpcPortForTest };

// Native commands via @tauri-apps/api/core
export async function nativePing(name: string): Promise<string> {
  if (!isTauri()) return `web-fallback: pong ${name}`;
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<string>("ping", { name });
}

export async function getSecret(key: string): Promise<string | null> {
  if (!isTauri()) return null;
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<string | null>("get_secret", { key });
}

export async function setSecret(key: string, secret: string): Promise<void> {
  if (!isTauri()) return;
  const { invoke } = await import("@tauri-apps/api/core");
  await invoke<void>("set_secret", { key, secret });
}

// Daemon client (HTTP + WebSocket IPC)
// IPC bearer token from the Tauri bootstrap (per-app-run random credential).
// Cached after first fetch; empty string marks "unavailable" (dev browser).
let cachedIpcToken: string | null = null;

export function _setIpcTokenForTest(token: string | null): void {
  cachedIpcToken = token;
}

async function ipcToken(): Promise<string | null> {
  if (cachedIpcToken) return cachedIpcToken;
  if (!isTauri()) {
    cachedIpcToken = "";
    return null;
  }
  try {
    const { invoke } = await import("@tauri-apps/api/core");
    cachedIpcToken = await invoke<string>("get_ipc_token");
  } catch {
    cachedIpcToken = "";
  }
  return cachedIpcToken || null;
}

async function req<T>(path: string, init?: RequestInit): Promise<T> {
  const [url, token] = await Promise.all([httpBaseUrl(), ipcToken()]);
  const res = await fetch(`${url}${path}`, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...init?.headers,
    },
  });
  if (!res.ok) {
    throw new Error(`Daemon IPC ${path}: ${res.status} ${await res.text()}`);
  }
  // 201/204 routes (e.g. POST /credentials) return an empty body — not JSON.
  const text = await res.text();
  return (text ? JSON.parse(text) : null) as T;
}

// Health & System
export async function daemonHealth(): Promise<{ ok: boolean }> {
  return req<{ ok: boolean }>("/health");
}

export async function daemonShutdown(): Promise<void> {
  await req("/shutdown", { method: "POST" });
}

// Server Profiles
export async function listServers(): Promise<ServerProfile[]> {
  const res = await req<{ data: ServerProfile[] }>("/servers");
  return res.data;
}

export async function getServer(uuid: string): Promise<ServerProfile | null> {
  try {
    const res = await req<{ data: ServerProfile }>(`/servers/${uuid}`);
    return res.data;
  } catch {
    return null;
  }
}

export interface UpsertServerInput {
  name: string;
  panelUrl: string;
  nodeId?: number | null;
  uuid: string;
  credentialsRef: string;
}

export async function upsertServer(input: UpsertServerInput): Promise<ServerProfile> {
  const res = await req<{ data: ServerProfile }>("/servers", {
    method: "POST",
    body: JSON.stringify(input),
  });
  return res.data;
}

export async function deleteServer(uuid: string): Promise<boolean> {
  await req(`/servers/${encodeURIComponent(uuid)}`, { method: "DELETE" });
  return true;
}

// Chat Sessions
export async function listSessions(serverUuid: string): Promise<ChatSession[]> {
  const res = await req<{ data: ChatSession[] }>(`/sessions?server=${encodeURIComponent(serverUuid)}`);
  return res.data;
}

export async function createSession(serverUuid: string, title?: string): Promise<ChatSession> {
  const res = await req<{ data: ChatSession }>("/sessions", {
    method: "POST",
    body: JSON.stringify({ serverUuid, title }),
  });
  return res.data;
}

/** Deletes mirrored backends before local rows; backend failures reject, retaining local rows. */
export async function deleteSessions(ids: string[]): Promise<{ deleted: number }> {
  const res = await req<{ data: { deleted: number } }>("/sessions", {
    method: "DELETE",
    body: JSON.stringify({ ids }),
  });
  return res.data;
}

export async function updateSession(
  id: string,
  patch: { title?: string; pinned?: boolean }
): Promise<ChatSession> {
  const res = await req<{ data: ChatSession }>(`/sessions/${encodeURIComponent(id)}`, {
    method: "PATCH",
    body: JSON.stringify(patch),
  });
  return res.data;
}

export interface ContextSettings {
  limit: number;
  autoCompact: boolean;
  threshold: number;
}

export async function getContextSettings(): Promise<ContextSettings> {
  return (await req<{ data: ContextSettings }>("/settings/context")).data;
}

export async function saveContextSettings(s: ContextSettings): Promise<ContextSettings> {
  const res = await req<{ data: ContextSettings }>("/settings/context", {
    method: "PUT",
    body: JSON.stringify(s),
  });
  return res.data;
}

// Chat Messages & Turn Execution
export async function listMessages(sessionId: string): Promise<ChatMessage[]> {
  const res = await req<{ data: ChatMessage[] }>(`/sessions/${sessionId}/messages`);
  return res.data;
}

export async function sendMessage(
  sessionId: string,
  content: string,
  confirmDestructive = false,
  planMode = false
): Promise<{ reply: string; compacted: boolean }> {
  const res = await req<{ data: { reply: string; compacted: boolean } }>(
    `/sessions/${sessionId}/messages`,
    {
      method: "POST",
      body: JSON.stringify({ content, confirmDestructive, planMode }),
    }
  );
  return res.data;
}

/**
 * Ask the daemon to stop the running turn. Completed work is already durable,
 * so this is a checkpoint, not a rollback: the next turn resumes from it.
 * Resolves false when nothing was running (the turn finished first).
 */
export async function abortSession(sessionId: string): Promise<boolean> {
  const res = await req<{ data: { stopped: boolean } }>(`/sessions/${sessionId}/abort`, {
    method: "POST",
  });
  return res.data.stopped;
}

export async function compactSession(sessionId: string): Promise<string> {
  const res = await req<{ data: { summary: string } }>(`/sessions/${sessionId}/compact`, {
    method: "POST",
  });
  return res.data.summary;
}

// Workspace & Docs
export interface WorkspaceInfo {
  setup_done: boolean;
  setup: {
    description?: string;
    context?: string;
    conventions?: string;
    instructions?: string;
  };
  docs: string[];
}

export async function getWorkspace(serverUuid: string): Promise<WorkspaceInfo> {
  const res = await req<{ data: WorkspaceInfo }>(`/workspace/${serverUuid}`);
  return res.data;
}

export async function saveWorkspaceSetup(
  serverUuid: string,
  setup: { description?: string; context?: string; conventions?: string; instructions?: string }
): Promise<void> {
  await req(`/workspace/${serverUuid}`, {
    method: "POST",
    body: JSON.stringify(setup),
  });
}

/** Effective prompt preview: labeled sections, read-only policy, nonsecret settings. */
export interface PromptPreview {
  native: { systemPrompt: string };
  cli: { prefix: string };
  settings: ProviderStatus;
  sections: { label: string; source: string; readOnly: boolean }[];
}

export async function promptPreview(serverUuid: string): Promise<PromptPreview> {
  const res = await req<{ data: PromptPreview }>(`/workspace/${serverUuid}/prompt-preview`);
  return res.data;
}

export async function readDoc(serverUuid: string, name: string): Promise<string | null> {
  try {
    const res = await req<{ data: { content: string } }>(
      `/workspace/${serverUuid}/docs?name=${encodeURIComponent(name)}`
    );
    return res.data.content;
  } catch {
    return null;
  }
}

export async function writeDoc(serverUuid: string, name: string, content: string): Promise<string> {
  const res = await req<{ data: { name: string } }>(`/workspace/${serverUuid}/docs`, {
    method: "POST",
    body: JSON.stringify({ name, content }),
  });
  return res.data.name;
}

// WebSockets — browser WS cannot set headers: token goes on the first frame.
export function connectLogs(onLine: (line: string) => void): () => void {
  let closed = false;
  let ws: WebSocket | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let attempts = 0;

  const connect = () => {
    void wsBaseUrl().then((url) => {
      if (closed) return;
      const sock = new WebSocket(`${url}/logs`);
      ws = sock;
      sock.onopen = () => {
        attempts = 0;
        void ipcToken().then((t) => {
          if (t && !closed && sock.readyState === WebSocket.OPEN) {
            sock.send(JSON.stringify({ type: "auth", token: t }));
          }
        });
      };
      sock.onmessage = (ev) => onLine(String(ev.data));
      sock.onclose = () => {
        if (closed) return;
        attempts += 1;
        retryTimer = setTimeout(connect, Math.min(1000 * attempts, 5000));
      };
    });
  };
  connect();

  return () => {
    closed = true;
    if (retryTimer !== null) clearTimeout(retryTimer);
    ws?.close();
  };
}

export interface AgentEventPayload {
  type: string;
  taskId?: string;
  sessionId?: string;
  serverUuid?: string;
  serverId?: string;
  prompt?: string;
  n?: number;
  tool?: string;
  argsPreview?: string;
  ok?: boolean;
  status?: string;
  summary?: string;
  runId?: string;
  toolCallId?: string;
  text?: string;
  seq?: number;
  ts?: string;
  approvalId?: string;
  args?: Record<string, unknown>;
  /** agent:usage — live context size for the session (taskId). */
  contextTokens?: number;
  limit?: number;
}

export function connectAgentEvents(
  onEvent: (event: AgentEventPayload) => void,
  /** Fired when the subscription is (re)established against a daemon process
   * the client may have missed events from — refetch canonical state. */
  onResync?: () => void
): () => void {
  let lastSeq = 0; // watermark: highest seq delivered to the app
  let epoch = 0; // daemon process identity from the attach ack
  let closed = false;
  let ws: WebSocket | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let attempts = 0;

  const connect = () => {
    void wsBaseUrl().then((url) => {
      if (closed) return;
      const sock = new WebSocket(`${url}/agent`);
      ws = sock;
      sock.onopen = () => {
        attempts = 0;
        void ipcToken().then((t) => {
          // Guard: token fetch can resolve after this socket closed/reconnected.
          if (t && !closed && sock.readyState === WebSocket.OPEN) {
            sock.send(JSON.stringify({ type: "auth", token: t, lastSeq }));
          }
        });
      };
      sock.onmessage = (ev) => {
        let data: Record<string, unknown>;
        try {
          data = JSON.parse(String(ev.data));
        } catch {
          return; // ignore malformed frame
        }
        if (typeof data.seq !== "number") {
          // Attach ack — carries the daemon process epoch. A new epoch means the
          // daemon restarted: the watermark refers to a dead sequence space.
          if (typeof data.epoch === "number" && data.epoch !== epoch) {
            epoch = data.epoch as number;
            lastSeq = 0;
            onResync?.();
          }
          return;
        }
        if ((data.seq as number) > lastSeq + 1) {
          // Gap: events between the watermark and this frame were missed
          // (buffer overflow on reconnect) — refetch canonical state.
          onResync?.();
        }
        if ((data.seq as number) <= lastSeq) return; // replay/live overlap — dedupe
        lastSeq = data.seq as number;
        onEvent(data as unknown as AgentEventPayload);
      };
      sock.onclose = () => {
        if (closed) return;
        // Daemon down or restarting — retry with capped backoff. Missed events
        // are recovered via the watermark replay on the next successful auth.
        attempts += 1;
        retryTimer = setTimeout(connect, Math.min(1000 * attempts, 5000));
      };
    });
  };
  connect();

  return () => {
    closed = true;
    if (retryTimer !== null) clearTimeout(retryTimer);
    ws?.close();
  };
}

// --- Onboarding (Act 2) ---

export async function providerStatus(): Promise<ProviderStatus> {
  const res = await req<{ data: ProviderStatus }>("/provider/status");
  return res.data;
}

export interface ProviderCheckInput {
  provider?: string;
  apiKey?: string;
  model?: string;
  baseUrl?: string | null;
}

export async function providerCheck(
  input: ProviderCheckInput
): Promise<{ ok: boolean; detail: string }> {
  const res = await req<{ data: { ok: boolean; detail: string } }>("/provider/check", {
    method: "POST",
    body: JSON.stringify(input),
  });
  return res.data;
}

export interface ProviderConfigInput {
  provider: string;
  apiKey: string;
  model: string;
  baseUrl?: string | null;
}

export async function providerConfig(input: ProviderConfigInput): Promise<ProviderStatus> {
  const res = await req<{ data: ProviderStatus }>("/provider/config", {
    method: "POST",
    body: JSON.stringify(input),
  });
  return res.data;
}

/** Wrap a secret as a JWT and store it in Windows Credential Manager (daemon-side). */
export async function storeCredential(ref: string, secret: string): Promise<void> {
  await req("/credentials", { method: "POST", body: JSON.stringify({ ref, secret }) });
}

export interface PteroConnectInput {
  panelUrl: string;
  clientKeyRef: string;
  appKeyRef?: string | null;
}

export interface PteroConnectResult {
  servers: PteroServerSummary[];
  appKeyUsed: boolean;
  appKeyError?: string;
  clientKeyError?: string;
}

export async function pteroConnect(input: PteroConnectInput): Promise<PteroConnectResult> {
  const res = await req<{ data: PteroConnectResult }>("/pterodactyl/connect", {
    method: "POST",
    body: JSON.stringify(input),
  });
  return res.data;
}

export async function listAccessPoints(): Promise<PteroAccessPoint[]> {
  const res = await req<{ data: PteroAccessPoint[] }>("/access-points");
  return res.data;
}

export interface AddAccessPointInput {
  name: string;
  panelUrl: string;
  clientKeyRef: string;
  appKeyRef?: string | null;
}

export async function addAccessPoint(input: AddAccessPointInput): Promise<PteroAccessPoint> {
  const res = await req<{ data: PteroAccessPoint }>("/access-points", {
    method: "POST",
    body: JSON.stringify(input),
  });
  return res.data;
}

export async function deleteAccessPoint(id: number): Promise<boolean> {
  await req(`/access-points/${id}`, { method: "DELETE" });
  return true;
}

/** Credential-ref slug for a panel URL (hostname, sanitized). */
export const panelSlug = (url: string): string => {
  try {
    return new URL(url).hostname.replace(/[^a-z0-9.-]/gi, "") || "panel";
  } catch {
    return "panel";
  }
};

// --- Act 2b: local agent CLI detection ---

/** Rescan Host button: daemon-side cache invalidation + fresh probe. */
export async function rescanAgents(): Promise<AgentCliInfo[]> {
  const res = await req<{ data: AgentCliInfo[] }>("/agents/detect", { method: "POST" });
  return res.data;
}

export async function detectAgents(): Promise<AgentCliInfo[]> {
  const res = await req<{ data: AgentCliInfo[] }>("/agents/detect");
  return res.data;
}

export async function selectAgent(id: string | null, model?: string): Promise<void> {
  await req("/agents/select", { method: "POST", body: JSON.stringify({ id, model }) });
}

export async function currentAgent(): Promise<AgentCurrent> {
  const res = await req<{ data: AgentCurrent }>("/agents/current");
  return res.data;
}

export async function agentModels(id: string): Promise<string[]> {
  const res = await req<AgentModelsResponse>(
    `/agents/models?id=${encodeURIComponent(id)}`
  );
  if (res.data.error) throw new Error(res.data.error);
  return res.data.models;
}

// --- Exact-call approvals ---

export async function grantApproval(
  approvalId: string,
  expected?: { serverUuid?: string; runId?: string; tool?: string; args?: Record<string, unknown> }
): Promise<void> {
  await req(`/approvals/${encodeURIComponent(approvalId)}/grant`, {
    method: "POST",
    body: JSON.stringify(expected ?? {}),
  });
}

export async function denyApproval(approvalId: string): Promise<void> {
  await req(`/approvals/${encodeURIComponent(approvalId)}/deny`, {
    method: "POST",
  });
}
