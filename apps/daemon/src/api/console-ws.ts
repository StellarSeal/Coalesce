// Wings console WebSocket stream. Protocol: .agents/docs/pterodactyl-client-api.md §3.
import type { PterodactylClient } from "./pterodactyl";

export interface ConsoleEvents {
  onLine?: (line: string) => void;
  onStatus?: (state: string) => void;
  onStats?: (stats: Record<string, unknown>) => void;
}

const RECONNECT_DELAY_MS = 5_000;
const AUTH_TIMEOUT_MS = 10_000;

export class ConsoleStream {
  private ws?: WebSocket;
  private closed = false;
  private authenticated = false;
  private connecting?: Promise<void>;
  private retry?: ReturnType<typeof setTimeout>;
  private authTimer?: ReturnType<typeof setTimeout>;
  private cancelConnect?: () => void;
  private refreshing = false;

  constructor(
    private client: PterodactylClient,
    private uuid: string,
    private events: ConsoleEvents = {}
  ) {}

  start(): Promise<void> {
    if (this.closed) return Promise.reject(new Error("Console stream is stopped"));
    if (this.connecting) return this.connecting;
    if (this.ws?.readyState === WebSocket.OPEN) {
      return this.authenticated ? Promise.resolve() : Promise.reject(new Error("Console authentication is refreshing"));
    }
    clearTimeout(this.retry);
    this.connecting = this.connect().finally(() => { this.connecting = undefined; });
    return this.connecting;
  }

  private async connect(): Promise<void> {
    const { token, socket } = await this.client.getWebsocketToken(this.uuid);
    if (this.closed) throw new Error("Console stream is stopped");
    const ws = new WebSocket(socket, { headers: { Origin: this.client.origin } } as unknown as string[]);
    this.ws = ws;
    this.authenticated = false;
    this.refreshing = false;
    await new Promise<void>((resolve, reject) => {
      let established = false;
      let settled = false;
      const fail = (message: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(this.authTimer);
        this.cancelConnect = undefined;
        reject(new Error(message));
        ws.close();
      };
      this.cancelConnect = () => fail("Console stream is stopped");
      this.authTimer = setTimeout(() => fail("Console authentication timed out"), AUTH_TIMEOUT_MS);
      ws.addEventListener("open", () => {
        if (this.closed || this.ws !== ws || ws.readyState !== WebSocket.OPEN) return;
        ws.send(JSON.stringify({ event: "auth", args: [token] }));
      });
      ws.addEventListener("message", (ev) => {
        if (this.closed || this.ws !== ws || (settled && !established)) return;
        let parsed: { event?: string; args?: string[] };
        try { parsed = JSON.parse(String(ev.data)); } catch { return; }
        if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.args ?? [])) return;
        if (parsed.event === "auth success") {
          clearTimeout(this.authTimer);
          this.authenticated = true;
          this.refreshing = false;
          established = true;
          settled = true;
          this.cancelConnect = undefined;
          resolve();
        } else if (parsed.event === "jwt error" || parsed.event === "daemon error") {
          if (!established) fail("Console authentication rejected");
          else {
            this.authenticated = false;
            ws.close();
          }
        } else if (established) {
          this.handle(parsed);
        }
      });
      ws.addEventListener("error", () => {
        if (!established) fail("Console connection failed");
        else ws.close();
      });
      ws.addEventListener("close", () => {
        if (this.ws !== ws) return;
        clearTimeout(this.authTimer);
        this.authenticated = false;
        if (!established) fail("Console closed before authentication");
        else this.scheduleReconnect();
      });
    });
  }

  private scheduleReconnect(): void {
    if (this.closed) return;
    clearTimeout(this.retry);
    this.retry = setTimeout(() => {
      void this.start().then(() => this.requestLogs()).catch(() => this.scheduleReconnect());
    }, RECONNECT_DELAY_MS);
  }

  private handle(parsed: { event?: string; args?: string[] }): void {
    switch (parsed.event) {
      case "console output":
        this.events.onLine?.(parsed.args?.[0] ?? "");
        break;
      case "status":
        this.events.onStatus?.(parsed.args?.[0] ?? "");
        break;
      case "stats":
        try { this.events.onStats?.(JSON.parse(parsed.args?.[0] ?? "{}")); } catch { /* malformed stats */ }
        break;
      case "token expiring":
      case "token expired":
        void this.reauth();
        break;
    }
  }

  private async reauth(): Promise<void> {
    const ws = this.ws;
    if (this.refreshing || this.closed || !ws || ws.readyState !== WebSocket.OPEN) return;
    this.refreshing = true;
    this.authenticated = false;
    this.authTimer = setTimeout(() => ws.close(), AUTH_TIMEOUT_MS);
    try {
      const { token } = await this.client.getWebsocketToken(this.uuid);
      if (this.closed || this.ws !== ws || ws.readyState !== WebSocket.OPEN) return;
      ws.send(JSON.stringify({ event: "auth", args: [token] }));
    } catch {
      if (this.ws === ws) ws.close();
    }
  }

  private send(event: string, args?: string[]): void {
    if (this.closed || !this.authenticated || this.ws?.readyState !== WebSocket.OPEN) {
      throw new Error("Console is not authenticated; reconnect before sending");
    }
    this.ws.send(JSON.stringify({ event, ...(args ? { args } : {}) }));
  }

  sendCommand(command: string): void {
    this.send("send command", [command]);
  }

  requestLogs(): void {
    this.send("send logs");
  }

  stop(): void {
    this.closed = true;
    this.authenticated = false;
    clearTimeout(this.retry);
    clearTimeout(this.authTimer);
    this.cancelConnect?.();
    this.ws?.close();
  }
}
