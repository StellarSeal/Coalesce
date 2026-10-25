import { loadConfig } from "./config";
import { initDb } from "./db";
import { logger, setLogLevel } from "./log";
import { startIpcServer } from "./ipc/server";
import { warmupAll } from "./agent/warmup";
import { runAgent } from "./agent";
import { watchParent } from "./watchdog";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";

const config = loadConfig();
setLogLevel(config.logLevel);
// Absolute store path: installed apps run the sidecar from Program Files -
// a cwd-relative db would scatter per-launch-context. Env override for tests.
const dbPath = process.env.COALESCE_DB_PATH ?? join(process.env.APPDATA ?? ".", "coalesce", "coalesce.db");
mkdirSync(dirname(dbPath), { recursive: true });
const db = initDb(dbPath);

let server: ReturnType<typeof startIpcServer> | undefined;

const shutdown = (reason: string): never => {
  logger.info("shutting down", { reason });
  server?.stop();
  db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
  db.close();
  process.exit(0);
};

// Windows: SIGINT fires on Ctrl+C; Tauri parent uses POST /shutdown (reliable path).
process.on("SIGINT", () => shutdown("sigint"));

server = startIpcServer(config, { db, shutdown });
logger.info("daemon ready", { port: config.ipcPort, panel: config.panelUrl });

// Warm-up: probe native provider, every panel, and every installed agent CLI.
// Fire-and-forget - IPC must accept immediately; results land in the log and
// gate CLI turns (see ipc/server.ts).
void warmupAll(db);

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
