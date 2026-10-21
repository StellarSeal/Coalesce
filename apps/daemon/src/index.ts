import { loadConfig } from "./config";
import { initDb } from "./db";
import { logger, setLogLevel } from "./log";
import { startIpcServer } from "./ipc/server";
import { runAgent } from "./agent";

const config = loadConfig();
setLogLevel(config.logLevel);
const db = initDb("coalesce.db");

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
