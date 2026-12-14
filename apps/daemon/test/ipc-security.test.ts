import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { loadConfig } from "../src/config";
import { initDb, type Db } from "../src/db";
import { startIpcServer, validateProviderBaseUrl } from "../src/ipc/server";
import { initDataEncryptionForTests, resetDataEncryptionForTests } from "../src/security/envelope";

function wsHandshakeHeaders(origin?: string): Record<string, string> {
  const headers: Record<string, string> = {
    connection: "Upgrade",
    upgrade: "websocket",
    "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
    "sec-websocket-version": "13",
  };
  if (origin !== undefined) headers.origin = origin;
  return headers;
}

function openAuthenticatedWs(url: string, token: string, origin?: string): Promise<{ firstMessage: string }> {
  return new Promise((resolve, reject) => {
    const options = origin !== undefined ? { headers: { origin } } : undefined;
    const ws = options ? new WebSocket(url, options as never) : new WebSocket(url);
    const timer = setTimeout(() => {
      ws.close();
      reject(new Error(`WebSocket timeout for ${url}`));
    }, 3000);

    ws.onopen = () => {
      ws.send(JSON.stringify({ type: "auth", token }));
    };
    ws.onmessage = (event) => {
      clearTimeout(timer);
      const firstMessage = typeof event.data === "string" ? event.data : String(event.data);
      ws.close();
      resolve({ firstMessage });
    };
    ws.onerror = () => {
      clearTimeout(timer);
      reject(new Error(`WebSocket error for ${url}`));
    };
  });
}

describe("IPC security hardening", () => {
  let db: Db;
  let server: ReturnType<typeof startIpcServer> | null = null;
  const IPC_TOKEN = "test-ipc-token-0123456789abcdef";

  beforeEach(() => {
    initDataEncryptionForTests();
    db = initDb(":memory:");
    const config = {
      ...loadConfig({
        ...process.env,
        COALESCE_IPC_PORT: "18787",
        COALESCE_IPC_TOKEN: IPC_TOKEN,
        COALESCE_DEV_NO_AUTH: "0",
      }),
      ipcPort: 0,
    };
    server = startIpcServer(config, {
      db,
      shutdown: () => {},
    });
  });

  afterEach(() => {
    server?.stop(true);
    server = null;
    db?.close();
    resetDataEncryptionForTests();
  });

  test("rejects foreign Origin on /logs and /agent WebSockets and allows tauri.localhost or absent Origin", async () => {
    const port = server!.port;

    for (const path of ["/logs", "/agent"] as const) {
      const forbidden = await fetch(`http://127.0.0.1:${port}${path}`, {
        headers: wsHandshakeHeaders("https://evil.example"),
      });
      expect(forbidden.status).toBe(403);
    }

    const allowedWithOrigin = await openAuthenticatedWs(
      `ws://127.0.0.1:${port}/logs`,
      IPC_TOKEN,
      "http://tauri.localhost"
    );
    expect(JSON.parse(allowedWithOrigin.firstMessage).msg).toBe("logs stream attached");

    const allowedNoOrigin = await openAuthenticatedWs(`ws://127.0.0.1:${port}/agent`, IPC_TOKEN);
    expect(JSON.parse(allowedNoOrigin.firstMessage).msg).toBe("agent stream attached");
  });

  test("POST /mcp/approve enforces 65536-byte limit (413) and 401 rate limit (429)", async () => {
    const base = `http://127.0.0.1:${server!.port}/mcp/approve`;

    const oversized = "x".repeat(65_537);
    const tooLargeRes = await fetch(base, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: oversized,
    });
    expect(tooLargeRes.status).toBe(413);

    for (let i = 0; i < 20; i += 1) {
      const res = await fetch(base, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          token: "invalid-turn-token",
          tool: "file_write",
          target: "a1b2c3d4",
          args: {},
        }),
      });
      expect(res.status).toBe(401);
    }

    const throttled = await fetch(base, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        token: "invalid-turn-token",
        tool: "file_write",
        target: "a1b2c3d4",
        args: {},
      }),
    });
    expect(throttled.status).toBe(429);
  });

  test("validateProviderBaseUrl allows safe endpoints and rejects unsafe schemes, creds, and public HTTP", () => {
    expect(validateProviderBaseUrl("https://api.openai.com/v1/")).toBe("https://api.openai.com/v1");
    expect(validateProviderBaseUrl("http://127.0.0.1:11434/v1")).toBe("http://127.0.0.1:11434/v1");
    expect(validateProviderBaseUrl("http://localhost:11434/v1/")).toBe("http://localhost:11434/v1");
    expect(validateProviderBaseUrl("http://192.168.1.50:8000/v1")).toBe("http://192.168.1.50:8000/v1");
    expect(validateProviderBaseUrl("http://100.64.0.5:8000/v1")).toBe("http://100.64.0.5:8000/v1");

    expect(() => validateProviderBaseUrl("http://api.openai.com/v1")).toThrow();
    expect(() => validateProviderBaseUrl("file:///etc/passwd")).toThrow();
    expect(() => validateProviderBaseUrl("https://u:p@api.openai.com/v1")).toThrow();
  });

  test("POST /provider/check and /provider/config return 400 on unsafe baseUrl", async () => {
    const authHeaders = {
      authorization: `Bearer ${IPC_TOKEN}`,
      "content-type": "application/json",
    };
    const badUrls = [
      "http://api.openai.com/v1",
      "file:///etc/passwd",
      "https://u:p@api.openai.com/v1",
    ];

    for (const baseUrl of badUrls) {
      const checkRes = await fetch(`http://127.0.0.1:${server!.port}/provider/check`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ baseUrl }),
      });
      expect(checkRes.status).toBe(400);

      const cfgRes = await fetch(`http://127.0.0.1:${server!.port}/provider/config`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          provider: "openai-compatible",
          apiKey: "sk-test-1234567890",
          model: "gpt-4o-mini",
          baseUrl,
        }),
      });
      expect(cfgRes.status).toBe(400);
    }
  });
});
