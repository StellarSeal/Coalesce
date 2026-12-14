import { databasePath } from "./paths";
import { loadConfig } from "./config";
import { initDataEncryption } from "./security/envelope";
import { initDb } from "./db";
import { logger, setLogLevel } from "./log";
import { startIpcServer } from "./ipc/server";
import { warmupAll } from "./agent/warmup";
import { runAgent } from "./agent";
import { watchParent } from "./watchdog";
import { sweepStaleRunConfigs } from "./agent/boundary";
import { sweepStaleWorkspaceFiles } from "./workspace";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

const config = loadConfig();
setLogLevel(config.logLevel);
// Absolute store path: installed apps run the sidecar from Program Files -
// a cwd-relative db would scatter per-launch-context. Env override for tests.
const dbPath = databasePath();
mkdirSync(dirname(dbPath), { recursive: true });
await initDataEncryption({ allowBootstrap: true });
const db = initDb(dbPath);

let server: ReturnType<typeof startIpcServer> | undefined;

const shutdown = (reason: string, code = 0): never => {
  logger.info("shutting down", { reason });
  server?.stop();
  try {
    sweepStaleWorkspaceFiles();
  } catch {
    // non-fatal during shutdown
  }
  db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
  db.close();
  process.exit(code);
};

// Windows: SIGINT fires on Ctrl+C; Tauri parent uses POST /shutdown (reliable path).
process.on("SIGINT", () => shutdown("sigint"));
process.on("SIGTERM", () => shutdown("sigterm"));
// A stray rejection in fire-and-forget work must not take the daemon down.
process.on("unhandledRejection", (reason) => {
  logger.error("unhandled rejection", { error: reason instanceof Error ? reason.stack ?? reason.message : String(reason) });
});
// State is unknown after an uncaught throw: log it, close the db cleanly, exit
// non-zero so the desktop supervisor restarts a fresh daemon.
process.on("uncaughtException", (err) => {
  logger.error("uncaught exception", { error: err.stack ?? err.message });
  try {
    shutdown("crash", 1);
  } catch {
    process.exit(1);
  }
});

server = startIpcServer(config, { db, shutdown });
logger.info("daemon ready", { port: config.ipcPort, panel: config.panelUrl, bootMs: Math.round(process.uptime() * 1000) });

// Warm-up: defer passive native-provider and panel probes briefly so initial
// desktop IPC requests (/health, /access-points, /servers) are served
// immediately without competing with PowerShell DPAPI or network spawns.
const warmupTimer = setTimeout(() => {
  void warmupAll(db);
}, 1500);
warmupTimer.unref?.();

const sweepTimer = setTimeout(() => {
  try {
    sweepStaleRunConfigs();
    const swept = sweepStaleWorkspaceFiles();
    if (swept > 0) logger.info("swept expired workspace files", { count: swept });
  } catch (e) {
    logger.warn("workspace cache sweep failed", { error: e instanceof Error ? e.message : String(e) });
  }
}, 3000);
sweepTimer.unref?.();

// Parent watchdog: the desktop passes its PID; if it dies (crash, installer
// replacement, taskkill), self-terminate so we never orphan on the IPC port.
const parentPid = Number(process.env.COALESCE_PARENT_PID ?? "");
if (Number.isInteger(parentPid) && parentPid > 0) {
  watchParent(parentPid, () => shutdown("parent-exit"));
  logger.info("parent watchdog armed", { pid: parentPid });
}

// CLI task trigger (pre-IPC): bun src/index.ts --task "investigate TPS drops"
if (process.argv.includes("--task")) {
  const prompt = process.argv[process.argv.indexOf("--task") + 1] ?? "";
  await runAgent(db, {
    id: crypto.randomUUID(),
    serverUuid: config.serverUuid,
    prompt,
    createdAt: new Date().toISOString(),
  });
}
