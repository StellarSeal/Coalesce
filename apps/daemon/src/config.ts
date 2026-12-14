import { isCompiledSidecar } from "./security/envelope";

// Env-based config, validated once at boot. No .env parsing — Bun loads env natively.
// JWT secret is self-managed by security/jwt.ts (env → Credential Manager bootstrap),
// so the daemon boots clean on first run with zero env.

export interface Config {
  panelUrl: string; // optional default panel; panels now live in ptero_access_points
  serverUuid: string; // default server for CLI-triggered tasks
  ipcPort: number; // HTTP/WS port for desktop IPC
  logLevel: "debug" | "info" | "warn" | "error";
  ipcToken: string; // bearer credential from the Tauri bootstrap; empty = not set
  devNoAuth: boolean; // explicit unauthenticated development mode (no wildcard bypass)
  wsAuthTimeoutMs?: number; // deadline to receive first-frame auth before closing (default 5000ms)
}

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const panelUrl = (env.COALESCE_PANEL_URL ?? "").replace(/\/+$/, "");
  if (panelUrl && !/^https?:\/\//.test(panelUrl)) {
    throw new Error("COALESCE_PANEL_URL must be an http(s) URL");
  }
  const ipcPort = Number(env.COALESCE_IPC_PORT ?? 8787);
  if (!Number.isInteger(ipcPort) || ipcPort < 1024 || ipcPort > 65535) {
    throw new Error("COALESCE_IPC_PORT must be an integer in [1024, 65535]");
  }
  const level = env.COALESCE_LOG_LEVEL ?? "info";
  if (!["debug", "info", "warn", "error"].includes(level)) {
    throw new Error(`COALESCE_LOG_LEVEL invalid: ${level}`);
  }
  return {
    panelUrl,
    serverUuid: env.COALESCE_SERVER_UUID ?? "",
    ipcPort,
    logLevel: level as Config["logLevel"],
    ipcToken: env.COALESCE_IPC_TOKEN ?? "",
    devNoAuth: isCompiledSidecar() ? false : env.COALESCE_DEV_NO_AUTH === "1",
  };
}
