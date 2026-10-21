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
}
