// Minimal Pterodactyl client API application. Console WebSocket stream not implemented yet.

export class PterodactylClient {
  constructor(
    private panelUrl: string,
    private clientToken: string // "ptlc_..." client API key
  ) {}

  private async req(path: string, init?: RequestInit): Promise<unknown> {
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
    return res.json();
  }

  listServers(): Promise<unknown> {
    return this.req("/servers");
  }

  power(uuid: string, action: "start" | "stop" | "restart" | "kill"): Promise<unknown> {
    return this.req(`/servers/${uuid}/power`, {
      method: "POST",
      body: JSON.stringify({ action }),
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
    return this.req(
      `/servers/${uuid}/files/contents?file=${encodeURIComponent(path)}`
    ).then((r) => String((r as { content?: string }).content ?? ""));
  }

  writeFile(uuid: string, path: string, content: string): Promise<unknown> {
    return this.req(
      `/servers/${uuid}/files/write?file=${encodeURIComponent(path)}`,
      { method: "POST", body: content }
    );
  }
}
