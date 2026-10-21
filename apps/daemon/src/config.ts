// Env-based config, validated once at boot. No .env parsing — Bun loads env natively.

export interface Config {
  jwtSecret: string;
  panelUrl: string; // Pterodactyl panel base URL, no trailing slash
  serverUuid: string; // default server for CLI-triggered tasks
  ipcPort: number; // HTTP/WS port for desktop IPC
  logLevel: "debug" | "info" | "warn" | "error";
}

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const jwtSecret = env.COALESCE_JWT_SECRET;
  if (!jwtSecret || jwtSecret.length < 16) {
    throw new Error("COALESCE_JWT_SECRET must be set (min 16 chars)");
  }
  const panelUrl = (env.COALESCE_PANEL_URL ?? "").replace(/\/+$/, "");
  if (!/^https?:\/\//.test(panelUrl)) {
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
    jwtSecret,
    panelUrl,
    serverUuid: env.COALESCE_SERVER_UUID ?? "",
    ipcPort,
    logLevel: level as Config["logLevel"],
  };
}
