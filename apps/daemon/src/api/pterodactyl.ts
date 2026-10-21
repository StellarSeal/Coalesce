// Pterodactyl client API. Endpoint reference: .agents/docs/pterodactyl-client-api.md
// Verified against panel@1.0-develop: power body key is `signal`; WS token via /servers/{uuid}/websocket.

export interface WebsocketToken {
  token: string; // wings JWT, 10-min expiry
  socket: string; // wss://<node>/api/servers/<uuid>/ws
}

export class PterodactylClient {
  constructor(
    private panelUrl: string,
    private clientToken: string // "ptlc_..." client API key
  ) {}

  private async req<T = unknown>(path: string, init?: RequestInit): Promise<T> {
    const res = await fetch(`${this.panelUrl}/api/client${path}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${this.clientToken}`,
        "Content-Type": "application/json",
        Accept: "application/json",
        ...init?.headers,
      },
    });
    if (!res.ok) throw new Error(`Pterodactyl ${path}: ${res.status} ${await res.text()}`);
    return res.json() as Promise<T>;
  }

  /** List servers visible to this key. ponytail: first page only; add ?page=N walk when >50 servers. */
  listServers(): Promise<unknown> {
    return this.req("/servers");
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
    return this.req<{ content?: string }>(
      `/servers/${uuid}/files/contents?file=${encodeURIComponent(path)}`
    ).then((r) => String(r.content ?? ""));
  }

  /** Verified: POST (not PUT), raw content as body. */
  writeFile(uuid: string, path: string, content: string): Promise<unknown> {
    return this.req(`/servers/${uuid}/files/write?file=${encodeURIComponent(path)}`, {
      method: "POST",
      headers: { "Content-Type": "text/plain" },
      body: content,
    });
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

  chmodFiles(uuid: string, root: string, files: { file: string; mode: string }[]): Promise<unknown> {
    // ponytail: body shape from panel source conventions — verify against live panel on first use.
    return this.req(`/servers/${uuid}/files/chmod`, { method: "POST", body: JSON.stringify({ root, files }) });
  }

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

  listSubusers(uuid: string): Promise<unknown> {
    return this.req(`/servers/${uuid}/users`);
  }

  createSubuser(uuid: string, email: string, permissions: string[]): Promise<unknown> {
    return this.req(`/servers/${uuid}/users`, { method: "POST", body: JSON.stringify({ email, permissions }) });
  }

  updateSubuser(uuid: string, userUuid: string, permissions: string[]): Promise<unknown> {
    return this.req(`/servers/${uuid}/users/${userUuid}`, { method: "POST", body: JSON.stringify({ permissions }) });
  }

  deleteSubuser(uuid: string, userUuid: string): Promise<unknown> {
    return this.req(`/servers/${uuid}/users/${userUuid}`, { method: "DELETE" });
  }

  renameServer(uuid: string, name: string): Promise<unknown> {
    return this.req(`/servers/${uuid}/settings/rename`, { method: "POST", body: JSON.stringify({ name }) });
  }

  reinstallServer(uuid: string): Promise<unknown> {
    return this.req(`/servers/${uuid}/settings/reinstall`, { method: "POST" });
  }

  setDockerImage(uuid: string, dockerImage: string): Promise<unknown> {
    return this.req(`/servers/${uuid}/settings/docker-image`, { method: "PUT", body: JSON.stringify({ docker_image: dockerImage }) });
  }
}
