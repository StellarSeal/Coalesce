// Pterodactyl client API. Endpoint reference: .agents/docs/pterodactyl-client-api.md
// Verified against panel@1.0-develop: power body key is `signal`; WS token via /servers/{uuid}/websocket.

import type { PteroServerSummary } from "@coalesce/shared";
import { logger } from "../log";

/** Page cap for panel list walks; truncation is logged. */
const MAX_PAGES = 100;

export interface WebsocketToken {
  token: string; // wings JWT, 10-min expiry
  socket: string; // wss://<node>/api/servers/<uuid>/ws
}

export class PterodactylClient {
  constructor(
    private panelUrl: string,
    private clientToken: string // "ptlc_..." client API key
  ) {}

  /** Panel origin (scheme://host[:port]) for the console WebSocket Origin header. */
  get origin(): string {
    return new URL(this.panelUrl).origin;
  }

  private async req<T = unknown>(path: string, init?: RequestInit): Promise<T> {
    const res = await fetch(`${this.panelUrl}/api/client${path}`, {
      ...init,
      // Per-request deadline: a hung panel call must reject, not hold the turn
      // (and its session lock) forever. Caller signals compose with the deadline.
      signal: init?.signal
        ? AbortSignal.any([init.signal, AbortSignal.timeout(30_000)])
        : AbortSignal.timeout(30_000),
      headers: {
        Authorization: `Bearer ${this.clientToken}`,
        "Content-Type": "application/json",
        Accept: "application/json",
        ...init?.headers,
      },
    });
    if (!res.ok) throw new Error(`Pterodactyl ${path}: ${res.status} ${await res.text()}`);
    // Mutations answer 204 with no body; res.json() would throw on a write that succeeded.
    const text = await res.text();
    return (text ? JSON.parse(text) : null) as T;
  }

  /**
   * List servers visible to this key.
   *
   * Not every panel exposes the list at `/servers`: some (LUCKYVN among them)
   * serve it at the client root, `/api/client`, and return 404 for
   * `/api/client/servers` even though the per-server routes work normally.
   * Ask the root first, fall back to the documented route.
   *
   * Walks meta.pagination, merging pages into one list (capped at MAX_PAGES).
   */
  async listServers(): Promise<unknown> {
    let base = "/";
    const data: unknown[] = [];
    let first: Record<string, unknown> | null = null;
    for (let page = 1; page <= MAX_PAGES; page++) {
      let r: { data?: unknown[]; meta?: { pagination?: { total_pages?: number } } } | null;
      try {
        r = await this.req(`${base}?page=${page}`);
      } catch (err) {
        if (page !== 1 || base !== "/" || !(err instanceof Error) || !/\b404\b/.test(err.message)) throw err;
        base = "/servers";
        r = await this.req(`${base}?page=${page}`);
      }
      first ??= (r ?? {}) as Record<string, unknown>;
      data.push(...(r?.data ?? []));
      const total = r?.meta?.pagination?.total_pages ?? 1;
      if (page >= total) break;
      if (page === MAX_PAGES) logger.warn("server list truncated", { pages: total, kept: MAX_PAGES });
    }
    return { ...first, data };
  }

  getServer(uuid: string): Promise<unknown> {
    return this.req(`/servers/${uuid}`);
  }

  /** Live CPU/mem/disk/network + state. */
  getResources(uuid: string): Promise<unknown> {
    return this.req(`/servers/${uuid}/resources`);
  }

  /** Wings console WS credentials. JWT expires in 10 minutes — re-fetch on `token expiring`. */
  getWebsocketToken(uuid: string): Promise<WebsocketToken> {
    return this.req<{ data: { token: string; socket: string } }>(`/servers/${uuid}/websocket`)
      .then((r) => r.data);
  }

  power(uuid: string, signal: "start" | "stop" | "restart" | "kill"): Promise<unknown> {
    return this.req(`/servers/${uuid}/power`, {
      method: "POST",
      body: JSON.stringify({ signal }), // current source uses `signal`, not `action`
    });
  }

  sendCommand(uuid: string, command: string): Promise<unknown> {
    return this.req(`/servers/${uuid}/command`, {
      method: "POST",
      body: JSON.stringify({ command }),
    });
  }

  listFiles(uuid: string, path = "/"): Promise<unknown> {
    return this.req(`/servers/${uuid}/files/list?directory=${encodeURIComponent(path)}`);
  }

  readFile(uuid: string, path: string): Promise<string> {
    // LuckyVN fork returns the file body raw (text/plain); standard panels may wrap
    // non-JSON files as {"content": "..."}. Only unwrap an unambiguous single-key
    // JSON envelope on non-.json paths so real JSON configs are never mangled.
    return this.reqTextWithMeta(
      `/servers/${uuid}/files/contents?file=${encodeURIComponent(path)}`
    ).then(({ body, contentType }) => {
      if (
        contentType.toLowerCase().includes("application/json") &&
        !path.toLowerCase().endsWith(".json")
      ) {
        try {
          const j = JSON.parse(body) as unknown;
          if (
            j &&
            typeof j === "object" &&
            !Array.isArray(j) &&
            Object.keys(j).length === 1 &&
            typeof (j as { content?: unknown }).content === "string"
          ) {
            return (j as { content: string }).content;
          }
        } catch {
          // raw body — fall through
        }
      }
      return body;
    });
  }

  /** Raw-text variant of req for endpoints whose body is not JSON (LuckyVN file contents). */
  private async reqTextWithMeta(path: string): Promise<{ body: string; contentType: string }> {
    const res = await fetch(`${this.panelUrl}/api/client${path}`, {
      signal: AbortSignal.timeout(30_000),
      headers: {
        Authorization: `Bearer ${this.clientToken}`,
        Accept: "application/json",
      },
    });
    if (!res.ok) throw new Error(`Pterodactyl ${path}: ${res.status} ${await res.text()}`);
    return { body: await res.text(), contentType: res.headers.get("content-type") ?? "" };
  }

  /** Verified: POST (not PUT), raw content as body. */
  writeFile(uuid: string, path: string, content: string): Promise<unknown> {
    return this.req(`/servers/${uuid}/files/write?file=${encodeURIComponent(path)}`, {
      method: "POST",
      headers: { "Content-Type": "text/plain" },
      body: content,
    });
  }

  async readBinaryFile(uuid: string, path: string): Promise<Uint8Array> {
    const url = new URL(await this.downloadFile(uuid, path));
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) throw new Error("Invalid download URL");
    const res = await fetch(url, { signal: AbortSignal.timeout(120_000), redirect: "error" });
    if (!res.ok || !res.body) throw new Error(`Binary download failed: ${res.status}`);
    const limit = 256 * 1024 * 1024;
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > limit) throw new Error("Binary exceeds 256 MiB local processing limit; use metadata instead");
        chunks.push(value);
      }
    } finally {
      await reader.cancel();
      reader.releaseLock();
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
    return bytes;
  }

  downloadFile(uuid: string, path: string): Promise<string> {
    return this.req<{ attributes?: { url?: string } }>(
      `/servers/${uuid}/files/download?file=${encodeURIComponent(path)}`
    ).then((r) => {
      const url = r.attributes?.url;
      if (!url) throw new Error(`no signed url for ${path}`);
      return url;
    });
  }

  // --- File operations (audit gap closure, .agents/docs/mcp-audit.md) ---

  renameFiles(uuid: string, root: string, files: { from: string; to: string }[]): Promise<unknown> {
    return this.req(`/servers/${uuid}/files/rename`, { method: "PUT", body: JSON.stringify({ root, files }) });
  }

  copyFile(uuid: string, root: string, source: string): Promise<unknown> {
    return this.req(`/servers/${uuid}/files/copy`, { method: "POST", body: JSON.stringify({ root, source }) });
  }

  compressFiles(uuid: string, root: string, files: string[]): Promise<unknown> {
    return this.req(`/servers/${uuid}/files/compress`, { method: "POST", body: JSON.stringify({ root, files }) });
  }

  decompressFile(uuid: string, root: string, file: string): Promise<unknown> {
    return this.req(`/servers/${uuid}/files/decompress`, { method: "POST", body: JSON.stringify({ root, file }) });
  }

  deleteFiles(uuid: string, root: string, files: string[]): Promise<unknown> {
    return this.req(`/servers/${uuid}/files/delete`, { method: "POST", body: JSON.stringify({ root, files }) });
  }

  createFolder(uuid: string, root: string, name: string): Promise<unknown> {
    return this.req(`/servers/${uuid}/files/create-folder`, { method: "POST", body: JSON.stringify({ root, name }) });
  }

  pullFile(uuid: string, url: string, directory: string): Promise<unknown> {
    return this.req(`/servers/${uuid}/files/pull`, { method: "POST", body: JSON.stringify({ url, directory }) });
  }

  getActivity(uuid: string, page = 1): Promise<unknown> {
    return this.req(`/servers/${uuid}/activity?page=${page}`);
  }

  // --- Backups ---

  listBackups(uuid: string, page = 1): Promise<unknown> {
    return this.req(`/servers/${uuid}/backups?page=${page}`);
  }

  createBackup(uuid: string, name?: string): Promise<unknown> {
    return this.req(`/servers/${uuid}/backups`, { method: "POST", body: JSON.stringify(name ? { name } : {}) });
  }

  getBackup(uuid: string, backupId: string): Promise<unknown> {
    return this.req(`/servers/${uuid}/backups/${backupId}`);
  }

  backupDownloadUrl(uuid: string, backupId: string): Promise<string> {
    return this.req<{ attributes?: { url?: string } }>(`/servers/${uuid}/backups/${backupId}/download`)
      .then((r) => {
        const url = r.attributes?.url;
        if (!url) throw new Error(`no signed url for backup ${backupId}`);
        return url;
      });
  }

  toggleBackupLock(uuid: string, backupId: string): Promise<unknown> {
    return this.req(`/servers/${uuid}/backups/${backupId}/lock`, { method: "POST" });
  }

  restoreBackup(uuid: string, backupId: string, truncate = false): Promise<unknown> {
    return this.req(`/servers/${uuid}/backups/${backupId}/restore`, {
      method: "POST",
      body: JSON.stringify({ truncate }),
    });
  }

  deleteBackup(uuid: string, backupId: string): Promise<unknown> {
    return this.req(`/servers/${uuid}/backups/${backupId}`, { method: "DELETE" });
  }

  // --- Startup variables ---

  listStartupVariables(uuid: string): Promise<unknown> {
    return this.req(`/servers/${uuid}/startup`);
  }

  updateStartupVariable(uuid: string, key: string, value: string): Promise<unknown> {
    return this.req(`/servers/${uuid}/startup/variable`, { method: "PUT", body: JSON.stringify({ key, value }) });
  }

  // --- Full client-scope coverage (admin/ptla_ excluded by design) ---

  listSchedules(uuid: string): Promise<unknown> {
    return this.req(`/servers/${uuid}/schedules`);
  }

  createSchedule(uuid: string, data: Record<string, unknown>): Promise<unknown> {
    return this.req(`/servers/${uuid}/schedules`, { method: "POST", body: JSON.stringify(data) });
  }

  getSchedule(uuid: string, scheduleId: number): Promise<unknown> {
    return this.req(`/servers/${uuid}/schedules/${scheduleId}`);
  }

  updateSchedule(uuid: string, scheduleId: number, data: Record<string, unknown>): Promise<unknown> {
    return this.req(`/servers/${uuid}/schedules/${scheduleId}`, { method: "POST", body: JSON.stringify(data) });
  }

  executeSchedule(uuid: string, scheduleId: number): Promise<unknown> {
    return this.req(`/servers/${uuid}/schedules/${scheduleId}/execute`, { method: "POST" });
  }

  deleteSchedule(uuid: string, scheduleId: number): Promise<unknown> {
    return this.req(`/servers/${uuid}/schedules/${scheduleId}`, { method: "DELETE" });
  }

  listScheduleTasks(uuid: string, scheduleId: number): Promise<unknown> {
    return this.req(`/servers/${uuid}/schedules/${scheduleId}/tasks`);
  }

  createScheduleTask(uuid: string, scheduleId: number, data: Record<string, unknown>): Promise<unknown> {
    return this.req(`/servers/${uuid}/schedules/${scheduleId}/tasks`, { method: "POST", body: JSON.stringify(data) });
  }

  deleteScheduleTask(uuid: string, scheduleId: number, taskId: number): Promise<unknown> {
    return this.req(`/servers/${uuid}/schedules/${scheduleId}/tasks/${taskId}`, { method: "DELETE" });
  }

  listAllocations(uuid: string): Promise<unknown> {
    return this.req(`/servers/${uuid}/network/allocations`);
  }

  setPrimaryAllocation(uuid: string, allocationId: number): Promise<unknown> {
    return this.req(`/servers/${uuid}/network/allocations/${allocationId}/primary`, { method: "POST" });
  }

  listDatabases(uuid: string): Promise<unknown> {
    return this.req(`/servers/${uuid}/databases`);
  }

  createDatabase(uuid: string, database: string, remote: string): Promise<unknown> {
    return this.req(`/servers/${uuid}/databases`, { method: "POST", body: JSON.stringify({ database, remote }) });
  }

  rotateDatabasePassword(uuid: string, databaseId: number): Promise<unknown> {
    return this.req(`/servers/${uuid}/databases/${databaseId}/rotate-password`, { method: "POST" });
  }

  deleteDatabase(uuid: string, databaseId: number): Promise<unknown> {
    return this.req(`/servers/${uuid}/databases/${databaseId}`, { method: "DELETE" });
  }

  renameServer(uuid: string, name: string): Promise<unknown> {
    return this.req(`/servers/${uuid}/settings/rename`, { method: "POST", body: JSON.stringify({ name }) });
  }

  setDockerImage(uuid: string, dockerImage: string): Promise<unknown> {
    return this.req(`/servers/${uuid}/settings/docker-image`, { method: "PUT", body: JSON.stringify({ docker_image: dockerImage }) });
  }
}

// --- Onboarding: panel-wide server enumeration (Act 2) ---
// Same module the MCP server wraps — a passing check here validates both the
// HTTP API path and the MCP tool layer beneath it.

async function appReq<T>(panelUrl: string, appKey: string, path: string): Promise<T> {
  const res = await fetch(`${panelUrl}/api/application${path}`, {
    signal: AbortSignal.timeout(30_000),
    headers: { Authorization: `Bearer ${appKey}`, Accept: "application/json" },
  });
  if (!res.ok) throw new Error(`Pterodactyl application ${path}: ${res.status} ${await res.text()}`);
  return res.json() as Promise<T>;
}

/** Every server on the panel via a ptla_ application key. ponytail: walks ≤10 pages; raise when >500 servers. */
export async function listAllApplicationServers(
  panelUrl: string,
  appKey: string
): Promise<PteroServerSummary[]> {
  const out: PteroServerSummary[] = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const r = await appReq<{
      data?: { attributes?: { uuid?: string; identifier?: string; name?: string; node_id?: number } }[];
      meta?: { pagination?: { total_pages?: number } };
    }>(panelUrl, appKey, `/servers?page=${page}`);
    for (const s of r.data ?? []) {
      // uuid = client-side identifier (short). The LuckyVN panel fork resolves client
      // routes by short identifier ONLY — full UUIDs 404 (verified live). Standard
      // panels accept both (identifier == uuid prefix), so emit the identifier here
      // to match listClientServers and keep imported rows usable for client ops.
      const a = s.attributes;
      if (!a) continue;
      const id = a.identifier ?? a.uuid;
      if (id) {
        out.push({
          uuid: String(id),
          name: a.name ?? "unnamed",
          nodeId: a.node_id ?? null,
        });
      }
    }
    const total = r.meta?.pagination?.total_pages ?? 1;
    if (page >= total) break;
    if (page === MAX_PAGES) logger.warn("application server list truncated", { pages: total, kept: MAX_PAGES });
  }
  return out;
}

/** Servers visible to a ptlc_ client key. Doubles as the reachability check. */
export async function listClientServers(
  panelUrl: string,
  clientKey: string
): Promise<PteroServerSummary[]> {
  const get = (path: string) =>
    fetch(`${panelUrl}/api/client${path}`, {
      signal: AbortSignal.timeout(30_000),
      headers: { Authorization: `Bearer ${clientKey}`, Accept: "application/json" },
    });
  // Some panels serve the list at the client root and 404 `/servers`; see listServers().
  type Page = {
    data?: {
      attributes?: { identifier?: string; name?: string; node?: { id?: number } };
      relationships?: { node?: { data?: { id?: number } } };
    }[];
    meta?: { pagination?: { total_pages?: number } };
  };
  let base = "";
  const rows: NonNullable<Page["data"]> = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    let res = await get(`${base}?page=${page}`);
    if (res.status === 404 && page === 1 && base === "") {
      base = "/servers";
      res = await get(`${base}?page=${page}`);
    }
    if (!res.ok) throw new Error(`Pterodactyl client /servers: ${res.status} ${await res.text()}`);
    const r = (await res.json()) as Page;
    rows.push(...(r.data ?? []));
    const total = r.meta?.pagination?.total_pages ?? 1;
    if (page >= total) break;
    if (page === MAX_PAGES) logger.warn("client server list truncated", { pages: total, kept: MAX_PAGES });
  }
  return rows
    .filter((s) => s.attributes?.identifier)
    .map((s) => ({
      uuid: String(s.attributes!.identifier),
      name: s.attributes!.name ?? "unnamed",
      nodeId: s.attributes!.node?.id ?? s.relationships?.node?.data?.id ?? null,
    }));
}

/** The client key verifies reachability; when an admin application key is supplied, merge all panel servers. */
export async function fetchPanelServers(
  panelUrl: string,
  clientKey: string,
  appKey?: string
): Promise<{
  servers: PteroServerSummary[];
  appKeyUsed: boolean;
  appKeyError?: string;
  clientKeyError?: string;
}> {
  if (!clientKey.trim()) throw new Error("Client API key required");
  const servers = await listClientServers(panelUrl, clientKey);
  if (!appKey) return { servers, appKeyUsed: false };
  try {
    const appServers = await listAllApplicationServers(panelUrl, appKey);
    const byUuid = new Map<string, PteroServerSummary>();
    for (const s of servers) byUuid.set(s.uuid, { ...s });
    for (const appSrv of appServers) {
      const existing = byUuid.get(appSrv.uuid);
      if (existing) {
        byUuid.set(appSrv.uuid, {
          ...existing,
          nodeId: appSrv.nodeId ?? existing.nodeId,
        });
      } else {
        byUuid.set(appSrv.uuid, { ...appSrv });
      }
    }
    return {
      servers: [...byUuid.values()],
      appKeyUsed: true,
    };
  } catch (e) {
    return { servers, appKeyUsed: false, appKeyError: e instanceof Error ? e.message : String(e) };
  }
}
