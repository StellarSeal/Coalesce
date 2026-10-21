// Wings console WebSocket stream. Protocol: .agents/docs/pterodactyl-client-api.md §3.
// Auth within 30s of connect; re-auth on `token expiring`/`token expired` (JWT 10-min).

import type { PterodactylClient } from "./pterodactyl";

export interface ConsoleEvents {
  onLine?: (line: string) => void;
  onStatus?: (state: string) => void;
  onStats?: (stats: Record<string, unknown>) => void;
}

const RECONNECT_DELAY_MS = 5_000;

export class ConsoleStream {
  private ws?: WebSocket;
  private closed = false;

  constructor(
    private client: PterodactylClient,
    private uuid: string,
    private events: ConsoleEvents = {}
  ) {}

  async start(): Promise<void> {
    const { token, socket } = await this.client.getWebsocketToken(this.uuid);
    const ws = new WebSocket(socket);
    this.ws = ws;
    // ponytail: Bun WS client sends no Origin header; wings may enforce panel origin.
    // If rejected, route via local proxy or Bun.serve relay — untested against live wings.
    ws.addEventListener("open", () => ws.send(JSON.stringify({ event: "auth", args: [token] })));
    ws.addEventListener("message", (ev) => this.handle(String(ev.data)));
    ws.addEventListener("close", () => {
      if (!this.closed) setTimeout(() => void this.start(), RECONNECT_DELAY_MS);
    });
  }

  private handle(raw: string): void {
    let parsed: { event?: string; args?: string[] };
    try {
      parsed = JSON.parse(raw);
    } catch {
      return; // non-JSON frame — drop
    }
    switch (parsed.event) {
      case "console output":
        this.events.onLine?.(parsed.args?.[0] ?? "");
        break;
      case "status":
        this.events.onStatus?.(parsed.args?.[0] ?? "");
        break;
      case "stats":
        try {
          this.events.onStats?.(JSON.parse(parsed.args?.[0] ?? "{}"));
        } catch { /* malformed stats frame — drop */ }
        break;
      case "token expiring":
      case "token expired":
        void this.reauth();
        break;
      default:
        break; // throttled, daemon message, install/backup events — ignored
    }
  }

  private async reauth(): Promise<void> {
    try {
      const { token } = await this.client.getWebsocketToken(this.uuid);
      this.ws?.send(JSON.stringify({ event: "auth", args: [token] }));
    } catch {
      this.ws?.close(); // triggers reconnect path
    }
  }

  /** Console command. Server must be running; needs control.console permission. */
  sendCommand(command: string): void {
    this.ws?.send(JSON.stringify({ event: "send command", args: [command] }));
  }

  /** Replay last N log lines (wings WebsocketLogCount). */
  requestLogs(): void {
    this.ws?.send(JSON.stringify({ event: "send logs" }));
  }

  stop(): void {
    this.closed = true;
    this.ws?.close();
  }
}
